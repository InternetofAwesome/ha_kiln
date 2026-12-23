/* N1050 profile card: Lovelace custom card, single file, no build, no external libs.
 *
 * resources:  - url: /local/n1050-profile-card.js   type: module
 * card:
 *   type: custom:n1050-profile-card
 *   node: kiln          # ESPHome node name with '-' as '_' (services esphome.<node>_start ...)
 *   hard_max: 750             # must match the firmware (kiln.yaml)
 *   min_sp: 20
 *   # optional: entity_prefix: kiln   (default = node)
 *   # optional: entities: {pv: sensor.x, sp: sensor.y, ...}
 *   # optional: recent_minutes: 30    (window of the lower graph)
 *   # optional: pb_span: 1520         (input span in deg C, used to estimate P; 1520 = type K)
 *
 * The card shows state, the whole run and a recent window with the output and estimated P and I; tapping it opens a
 * full-screen profile editor with the controls. The N1050 reports only its total output (MV), so:
 *   P = 100 (SP - PV) / band,  I = MV - P,  band = Pb% of pb_span.
 * I is left out while the output is pinned at 0 or 100 %. With Dt above 0 the N1050's D also reacts to SP steps
 * and cannot be estimated, so the I trace is labelled "I+D".
 * Series are told apart by dash pattern and end labels as well as colour.
 */
const MAX_STEPS = 32;
const MAX_TOTAL_S = 12 * 3600;
const SPIN_AFTER_MS = 250, LOAD_TIMEOUT_MS = 10000;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const line1 = (color, dash) => `style="stroke:${color}" stroke-width="1"${dash ? ` stroke-dasharray="${dash}"` : ""}`;
const STYLE = {
  sp: line1("#E69F00", "7 4"), preview: line1("#E69F00", "2 4"), pv: line1("#56B4E9"), p: `style="stroke:var(--primary-text-color)" stroke-width="1.75" stroke-dasharray="2 3"`,
  // total output: the one term the N1050 actually reports, so a little heavier than the estimates
  mv: `style="stroke:var(--primary-text-color)" stroke-width="1.75"`,
  // yellow leans towards the text colour so it stays visible on light themes
  i: line1("color-mix(in srgb, #F0E442 60%, var(--primary-text-color))", "12 4 2 4"),
};
const key = (st, label, id) => `<span${id ? ` id="${id}"` : ""}><svg viewBox="0 0 36 12"><path d="M0 6H36" fill="none" ${st}/></svg>${label}</span>`;
// whole-run setpoint polyline [[minutes, deg C]] of a list of steps
const planPts = (rows, start) => {
  let t = 0;
  const pts = [[0, start]];
  for (const s of rows) {
    t += s.r; pts.push([t, s.t]);
    t += s.h; pts.push([t, s.t]);
  }
  return pts;
};
// value of a step-held series [{t, v}] (sorted by t) at time t
const sample = (arr, times) => {
  let j = -1;
  return times.map((t) => {
    while (j + 1 < arr.length && arr[j + 1].t <= t) j++;
    return j < 0 ? NaN : arr[j].v;
  });
};
// SVG polylines, broken at non-finite values
const poly = (pts, X, Y, st) => {
  let out = "", run = [];
  const flush = () => { if (run.length > 1) out += `<polyline fill="none" points="${run.join(" ")}" ${st}/>`; run = []; };
  for (const [x, y] of pts) {
    if (Number.isFinite(x) && Number.isFinite(y)) run.push(`${X(x).toFixed(1)},${Y(y).toFixed(1)}`);
    else flush();
  }
  flush();
  return out;
};
const text = (x, y, t, anchor = "end", color = "var(--secondary-text-color)") => `<text x="${x}" y="${y}" style="fill:${color}" font-size="10" text-anchor="${anchor}">${t}</text>`;
const niceStep = (span, n) => [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500].find((s) => span / s <= n) || 1000;
const fmtT = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`;
};

class N1050ProfileCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._rows = [{ t: 100, r: 10, h: 10 }];
    this._dirty = false;
    this._hist = { pv: [], sp: [], mv: [], state: [] };
    this._sig = "";
    this._lastFetch = 0;
    this._fetching = false;
    this._unsub = null;
    this._deviceProfile = "";
    this._sensorProfile = "";
    this._built = false;
  }

  setConfig(cfg) {
    if (!cfg.node) throw new Error("node is required (ESPHome node name, '-' as '_')");
    const p = cfg.entity_prefix || cfg.node;
    const e = (domain, name) => `${domain}.${p}_${name}`;
    this._cfg = {
      hard_max: 750,
      min_sp: 20,
      recent_minutes: 30,
      pb_span: 1520,
      ...cfg,
      ent: {
        pv: e("sensor", "pv"), sp: e("sensor", "sp"), mv: e("sensor", "mv"),
        state: e("sensor", "profile_state"), phase: e("sensor", "profile_phase"),
        fault: e("sensor", "fault_reason"), error: e("sensor", "last_error"),
        profile: e("sensor", "profile"), step: e("sensor", "step"),
        elapsed: e("sensor", "elapsed"), remaining: e("sensor", "remaining"),
        deadman: e("sensor", "deadman_expiry"),
        pb: e("sensor", "pid_pb"), ir: e("sensor", "pid_ir"), dt: e("sensor", "pid_dt"),
        ...(cfg.entities || {}),
      },
    };
    if (!this._built) this._build();
  }

  getCardSize() { return 12; }

  set hass(h) {
    this._hass = h;
    if (!this._cfg) return;
    if (!this._unsub) this._subscribe();
    // only when the sensor itself changes: it lags the event and must not undo it
    const prof = this._val("profile");
    if (prof !== this._sensorProfile) { this._sensorProfile = prof; this._syncProfile(prof); }
    const sig = Object.keys(this._cfg.ent).map((k) => this._val(k)).join("|");
    if (sig !== this._sig) { this._sig = sig; this._renderLive(); }
    if (Date.now() - this._lastFetch > 10000) this._fetchHistory();
  }

  disconnectedCallback() {
    if (this._unsub) { this._unsub.then((u) => u && u()).catch(() => {}); this._unsub = null; }
  }

  // ---------- state helpers ----------
  _val(k) { const s = this._hass && this._hass.states[this._cfg.ent[k]]; return s ? s.state : undefined; }
  _num(k) { const v = parseFloat(this._val(k)); return Number.isFinite(v) ? v : null; }
  _state() { return this._val("state") || "UNKNOWN"; }
  _svc(name, data = {}) {
    return this._hass.callService("esphome", `${this._cfg.node}_${name}`, data);
  }

  // ---------- profile text <-> rows ----------
  _parse(text) {
    if (!text || text.startsWith("(") || text === "unknown" || text === "unavailable") return null;
    const rows = [];
    for (const part of text.split(";")) {
      const [t, r, h] = part.split(":").map(Number);
      if (![t, r, h].every(Number.isFinite)) return null;
      rows.push({ t, r: r / 60, h: h / 60 });
    }
    return rows;
  }
  _syncProfile(text) {
    // "(too long, see event)" is not a profile: keep what the event delivered
    if (text === undefined || text.startsWith("(") || text === this._deviceProfile) return;
    this._deviceProfile = text;
    this._plan = this._parse(text);
    if (this._plan && this._plan.length) {
      if (!this._pending()) this._dirty = false; // the device has what was edited
      if (!this._dirty) this._rows = this._plan.map((x) => ({ ...x }));
      this._renderTable();
    }
    if (this._sent && !this._pending(this._sent)) this._loadDone("");
    this._renderChart();
  }
  // true while the edited rows differ from the profile the device reports
  _pending(rows = this._rows) {
    const plan = this._plan || [];
    const sec = (m) => Math.round(m * 60);
    return rows.length !== plan.length || rows.some((x, i) =>
      !(Math.abs(x.t - plan[i].t) < 0.01 && sec(x.r) === sec(plan[i].r) && sec(x.h) === sec(plan[i].h)));
  }
  // rows to draw as a preview: edits the device has not confirmed
  // While the input is invalid the last valid preview stays, so the graph does not move.
  _preview() {
    if (!this._dirty || !this._pending()) this._lastPreview = null;
    else if (!this._validate().errs.length) this._lastPreview = this._rows.map((x) => ({ ...x }));
    return this._lastPreview || null;
  }
  _subscribe() {
    const conn = this._hass.connection;
    if (!conn || !conn.subscribeEvents) return;
    this._unsub = conn.subscribeEvents((ev) => {
      const text = ev && ev.data && ev.data.profile;
      if (typeof text !== "string") return;
      this._syncProfile(text);
      // the device answers a rejected load with the profile it already had
      if (this._sent) this._loadDone("Not accepted by the controller; check 'Last error'.");
    }, `esphome.${this._cfg.node}_profile`);
  }

  // ---------- validation (mirrors engine.cpp load()) ----------
  _validate() {
    const { hard_max, min_sp } = this._cfg;
    const errs = [];
    const bad = new Set();
    const rows = this._rows;
    if (rows.length === 0) errs.push("Add at least one step.");
    if (rows.length > MAX_STEPS) errs.push(`At most ${MAX_STEPS} steps.`);
    let total = 0;
    rows.forEach((x, i) => {
      if (![x.t, x.r, x.h].every(Number.isFinite)) { errs.push(`Step ${i + 1}: enter numbers.`); for (const k of ["t", "r", "h"]) if (!Number.isFinite(x[k])) bad.add(`${i}${k}`); return; }
      if (x.t > hard_max) { errs.push(`Step ${i + 1}: target above hard max (${hard_max} °C).`); bad.add(`${i}t`); }
      if (x.t < min_sp) { errs.push(`Step ${i + 1}: target below minimum (${min_sp} °C).`); bad.add(`${i}t`); }
      if (x.r < 0) { errs.push(`Step ${i + 1}: negative ramp.`); bad.add(`${i}r`); }
      if (x.h < 0) { errs.push(`Step ${i + 1}: negative hold.`); bad.add(`${i}h`); }
      total += Math.round(x.r * 60) + Math.round(x.h * 60);
    });
    if (rows.length && total > MAX_TOTAL_S) errs.push("Profile longer than 12 h.");
    if (rows.length && total <= 0) errs.push("Profile has zero length.");
    return { errs, bad, total };
  }
  _payload() {
    return {
      targets: this._rows.map((x) => x.t),
      ramp_s: this._rows.map((x) => Math.round(x.r * 60)),
      hold_s: this._rows.map((x) => Math.round(x.h * 60)),
    };
  }

  // ---------- DOM ----------
  _build() {
    this._built = true;
    this.shadowRoot.innerHTML = `
<style>
:host{display:block;font-family:var(--ha-font-family-body,Roboto,Noto,sans-serif);-webkit-font-smoothing:antialiased}
*{box-sizing:border-box}
ha-card{display:block;padding:16px;font-size:14px;color:var(--primary-text-color);cursor:pointer}
.head{display:flex;gap:10px;align-items:center}
.badge{width:36px;height:36px;border-radius:50%;flex:none;display:grid;place-items:center;--c:var(--state-inactive-color,#9e9e9e);color:var(--c);background:color-mix(in srgb,var(--c) 20%,transparent)}
.badge.on{--c:#E69F00}
.badge.bad{--c:var(--error-color,#db4437)}
.head .name{flex:1;min-width:0;line-height:20px;font-weight:500}
.head .name .dim{font-weight:400}
.expand{color:var(--secondary-text-color);--mdc-icon-size:20px}
.row{display:flex;gap:8px;justify-content:space-between;align-items:flex-end;flex-wrap:wrap}
.dim{color:var(--secondary-text-color);font-size:12px}
.v{font-size:24px;line-height:1.3;font-variant-numeric:tabular-nums}
.g{font-size:14px;color:var(--primary-text-color)}
.sec{margin-top:16px}
.fault{display:none;margin:12px 0;padding:12px;border-radius:8px;border:2px solid var(--error-color,#db4437);background:color-mix(in srgb,var(--error-color,#db4437) 12%,transparent);font-weight:500}
.fault.on{display:block}
svg.chart{width:100%;height:auto;display:block}
svg.chart polyline{vector-effect:non-scaling-stroke}
.leg{display:flex;gap:14px;font-size:12px;color:var(--secondary-text-color);align-items:center;justify-content:center;margin-top:6px;flex-wrap:wrap}
.leg svg{width:36px;height:12px;vertical-align:middle;margin-right:5px}
table{width:100%;border-collapse:collapse;margin-top:8px}
th,td{padding:6px 3px;text-align:left;border-bottom:1px solid var(--divider-color)}
th{color:var(--secondary-text-color);font-weight:500;font-size:12px}
tr.cur td:first-child{font-weight:700}
tr.cur td:first-child::before{content:"▶"}
td.acts{white-space:nowrap;text-align:right}
input{width:100%;max-width:90px;background:var(--input-fill-color,var(--secondary-background-color));color:var(--primary-text-color);border:0;border-bottom:1px solid var(--secondary-text-color);border-radius:4px 4px 0 0;padding:10px 8px;font-family:inherit;font-size:16px}
.mins{display:block;position:relative;max-width:90px}
.mins input{padding-right:24px}
.mins::after{content:"m";position:absolute;right:8px;top:50%;transform:translateY(-50%);color:var(--secondary-text-color);pointer-events:none}
input:focus{outline:0;border-bottom:2px solid var(--primary-color)}
input.bad{border-bottom:2px solid var(--error-color,#db4437);outline:2px dashed var(--error-color,#db4437)}
button{background:transparent;color:var(--primary-color);border:1px solid var(--divider-color);border-radius:999px;padding:10px 16px;font-size:14px;font-weight:500;font-family:inherit;cursor:pointer}
button:disabled{color:var(--disabled-text-color);border-color:var(--divider-color);cursor:not-allowed}
button.pri:enabled{background:var(--primary-color);border-color:var(--primary-color);color:var(--text-primary-color,#fff)}
button.stop:enabled{color:var(--error-color,#db4437);border:2px solid currentColor}
button.busy::after{content:"";display:inline-block;width:12px;height:12px;margin-left:8px;vertical-align:-2px;border:2px solid var(--primary-text-color);border-right-color:transparent;border-radius:50%;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
button.sm{padding:6px 10px}
button.icon{border:0;color:var(--primary-text-color);font-size:18px}
dialog{background:var(--card-background-color,#fff);color:var(--primary-text-color);font-size:14px;font-family:inherit}
#full{width:100vw;height:100vh;height:100dvh;max-width:100vw;max-height:100dvh;margin:0;padding:0;border:0}
#full[open]{display:flex;flex-direction:column}
.bar{display:flex;align-items:center;gap:12px;padding:10px 14px;border-bottom:1px solid var(--divider-color)}
.bar b{font-size:20px;font-weight:400;flex:1}
.body{flex:1;overflow:auto;padding:12px 16px;width:100%;max-width:760px;margin:0 auto}
.foot{display:flex;gap:10px;padding:12px 16px calc(12px + env(safe-area-inset-bottom));border-top:1px solid var(--divider-color);width:100%;max-width:760px;margin:0 auto}
.foot button{flex:1}
.errs{font-size:13px;margin-top:8px;color:var(--error-color,#db4437)}
#dlg{border:0;border-radius:var(--ha-dialog-border-radius,24px);padding:24px;max-width:380px;box-shadow:0 8px 32px rgba(0,0,0,.4)}
dialog::backdrop{background:rgba(0,0,0,.6)}
</style>
<ha-card id="card" tabindex="0" role="button" aria-label="Open kiln profile">
  <div class="head">
    <div class="badge" id="badge"><ha-icon id="icon"></ha-icon></div>
    <div class="name">Kiln<div class="dim"><span id="state"></span><span id="stepinfo"></span></div></div>
    <ha-icon class="expand" icon="mdi:arrow-expand"></ha-icon>
  </div>
  <div class="fault" id="fault"></div>
  <div class="sec"><div class="dim">Whole run: setpoint and actual</div>
    <svg class="chart" id="run" viewBox="0 0 340 170" role="img" aria-label="Setpoint and temperature over the run"></svg>
    <div class="leg">${key(STYLE.sp, "SP")}${key(STYLE.pv, "PV")}<span class="pre">${key(STYLE.preview, "Preview")}</span></div>
  </div>
  <div class="sec">
    <div class="row">
      <div><div class="dim">PV</div><div class="v" id="pv"></div></div>
      <div><div class="dim">SP</div><div class="v" id="sp"></div></div>
      <div><div class="dim">Output</div><div class="v" id="mv"></div></div>
    </div>
    <div class="row" style="margin-top:8px">
      <div class="dim">Pb <span class="g" id="pb"></span></div><div class="dim">Ir <span class="g" id="ir"></span></div><div class="dim">Dt <span class="g" id="dt"></span></div>
    </div>
    <div class="dim" style="margin-top:10px" id="rtitle"></div>
    <svg class="chart" id="recent" viewBox="0 0 340 300" role="img" aria-label="Recent setpoint, temperature and estimated PID terms"></svg>
    <div class="dim" id="pidnote"></div>
  </div>
</ha-card>
<dialog id="full">
  <div class="bar"><button class="sm icon" id="close" aria-label="Close">✕</button><b>Kiln profile</b><span id="state2"></span></div>
  <div class="body">
    <div class="row">
      <div><div class="dim">PV</div><div class="v" id="pv2"></div></div>
      <div><div class="dim">SP</div><div class="v" id="sp2"></div></div>
      <div><div class="dim">Output</div><div class="v" id="mv2"></div></div>
      <div><div class="dim">Remaining</div><div class="v" id="rem"></div></div>
      <div><div class="dim">Deadman</div><div class="v" id="dm"></div></div>
    </div>
    <div class="fault" id="fault2"></div>
    <button class="sm" id="clear" style="display:none">Clear fault</button>
    <svg class="chart" id="run2" viewBox="0 0 340 190" style="margin-top:10px" role="img" aria-label="Setpoint and temperature over the run"></svg>
    <div class="leg">${key(STYLE.sp, "SP")}${key(STYLE.pv, "PV")}<span class="pre">${key(STYLE.preview, "Preview")}</span></div>
    <table><thead><tr><th>#</th><th>Target °C</th><th>Ramp time</th><th>Hold time</th><th></th></tr></thead><tbody id="rows"></tbody></table>
    <div class="row" style="margin-top:12px;align-items:center"><button class="sm" id="add">+ Add step</button><span class="dim" id="info"></span></div>
    <div class="errs" id="errs"></div>
    <div class="dim" id="msg" style="margin-top:8px"></div>
  </div>
  <div class="foot"><button id="load">Load</button><button class="pri" id="start">▶ Start</button><button class="stop" id="abort">■ Abort</button></div>
</dialog>
<dialog id="dlg"><div id="dt_title" style="font-size:20px;font-weight:700"></div><p id="dmsg"></p>
  <div class="row"><button id="dno">Cancel</button><button class="pri" id="dyes"></button></div></dialog>`;
    const $ = (id) => this.shadowRoot.getElementById(id);
    this.$ = $;
    const open = () => { if (!$("full").open) $("full").showModal(); };
    $("card").onclick = open;
    $("card").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } };
    $("close").onclick = () => $("full").close();
    $("add").onclick = () => { this._dirty = true; this._rows.push({ t: 100, r: 10, h: 10 }); this._renderTable(); };
    $("load").onclick = () => this._load();
    $("start").onclick = () => this._confirmStart();
    $("abort").onclick = () => this._confirm("Abort", "Abort the run? Control stops (SP to minimum, RUN off).", () => this._svc("abort"));
    $("clear").onclick = () => this._svc("clear_fault");
    $("dno").onclick = () => $("dlg").close();
    this._renderTable();
    this._renderLive();
  }

  _confirm(action, html, fn) {
    const $ = this.$;
    $("dt_title").textContent = `Confirm: ${action}`;
    $("dmsg").innerHTML = html;
    $("dyes").textContent = action;
    $("dyes").onclick = () => { $("dlg").close(); fn(); };
    $("dlg").showModal();
  }

  _confirmStart() {
    const plan = this._plan;
    if (!plan || !plan.length) { this._msg("Load a profile first."); return; }
    if (this._dirty && this._pending()) { this._msg("Edits are not loaded yet: press Load first (or reload the page to discard)."); return; }
    const total = plan.reduce((a, x) => a + x.r * 60 + x.h * 60, 0);
    const peak = Math.max(...plan.map((x) => x.t));
    this._confirm("Start", `Start the oven? Heat will be applied.<br>${plan.length} steps, ${fmtT(total)}, peak ${peak}°C.`,
      () => this._svc("start"));
  }

  async _load() {
    const v = this._validate();
    if (v.errs.length) { this._renderTable(); return; }
    this._sent = this._rows.map((x) => ({ ...x }));
    this._msg("");
    this.$("load").disabled = true;
    this._spinTimer = setTimeout(() => this.$("load").classList.add("busy"), SPIN_AFTER_MS);
    this._loadTimer = setTimeout(() => this._loadDone("No reply from the controller."), LOAD_TIMEOUT_MS);
    try {
      await this._svc("load_profile", this._payload());
    } catch (e) { this._loadDone(`Load failed: ${e.message || e}`); }
  }
  _loadDone(msg) {
    this._sent = null;
    clearTimeout(this._spinTimer);
    clearTimeout(this._loadTimer);
    this.$("load").classList.remove("busy");
    this._msg(msg);
    this._renderLive();
    this._refreshValidation();
  }
  _msg(t) { this.$("msg").textContent = t; }

  _renderTable() {
    const $ = this.$;
    const v = this._validate();
    const tb = $("rows");
    tb.innerHTML = "";
    this._rows.forEach((x, i) => {
      const tr = document.createElement("tr");
      const cell = (k, val) => `<input data-i="${i}" data-k="${k}" type="number" step="any" value="${esc(val)}" class="${v.bad.has(`${i}${k}`) ? "bad" : ""}">`;
      const mins = (k, val) => `<td><span class="mins">${cell(k, val)}</span></td>`;
      tr.innerHTML = `<td>${i + 1}</td><td>${cell("t", x.t)}</td>${mins("r", x.r)}${mins("h", x.h)}
        <td class="acts"><button class="sm" data-a="up" data-i="${i}">↑</button> <button class="sm" data-a="dn" data-i="${i}">↓</button> <button class="sm" data-a="rm" data-i="${i}">×</button></td>`;
      tb.appendChild(tr);
    });
    tb.querySelectorAll("input").forEach((el) => {
      el.oninput = () => {
        this._dirty = true;
        this._rows[+el.dataset.i][el.dataset.k] = el.value === "" ? NaN : parseFloat(el.value);
        this._refreshValidation();
      };
    });
    tb.querySelectorAll("button").forEach((b) => {
      b.onclick = () => {
        const i = +b.dataset.i, a = b.dataset.a;
        this._dirty = true;
        if (a === "rm") this._rows.splice(i, 1);
        else if (a === "up" && i > 0) [this._rows[i - 1], this._rows[i]] = [this._rows[i], this._rows[i - 1]];
        else if (a === "dn" && i < this._rows.length - 1) [this._rows[i + 1], this._rows[i]] = [this._rows[i], this._rows[i + 1]];
        this._renderTable();
      };
    });
    this._refreshValidation();
    this._markStep();
  }

  _markStep() {
    const step = this._state() === "RUNNING" ? this._num("step") : null;
    this.shadowRoot.querySelectorAll("#rows tr").forEach((tr, i) => tr.classList.toggle("cur", i + 1 === step));
  }

  _refreshValidation() {
    const v = this._validate();
    const $ = this.$;
    this.shadowRoot.querySelectorAll("#rows input").forEach((el) => {
      el.classList.toggle("bad", v.bad.has(`${el.dataset.i}${el.dataset.k}`));
    });
    $("errs").innerHTML = v.errs.map((e) => `⚠ ${esc(e)}`).join("<br>");
    $("info").textContent = `${this._rows.length} of ${MAX_STEPS} steps · ${fmtT(v.total)} of 12:00:00 · hard max ${this._cfg.hard_max}°C` + (this._dirty && this._pending() ? " · preview, not loaded" : "");
    const st = this._state();
    $("load").disabled = !!this._sent || st === "RUNNING" || st === "PREFLIGHT" || v.errs.length > 0;
    this._renderChart();
  }

  _renderLive() {
    if (!this._built || !this._hass) return;
    const $ = this.$;
    const st = this._state();
    const icon = { RUNNING: "fire", PREFLIGHT: "timer-sand", IDLE: "power-standby", DONE: "check", FAULT: "alert" }[st] || "help";
    $("icon").setAttribute("icon", `mdi:${icon}`);
    $("badge").className = `badge${st === "RUNNING" || st === "PREFLIGHT" ? " on" : st === "FAULT" ? " bad" : ""}`;
    $("state").textContent = $("state2").textContent = st[0] + st.slice(1).toLowerCase();
    const step = this._num("step"), phase = this._val("phase"), rem = this._num("remaining");
    const n = this._plan ? this._plan.length : 0;
    const left = st === "RUNNING" && rem !== null ? fmtT(rem) : "–";
    $("stepinfo").textContent = st === "RUNNING" && step ? ` · Step ${step} of ${n} · ${phase} · ${left} left` : "";
    const f = (v, u, d = 1) => (v === null ? "–" : `${v.toFixed(d)}${u}`);
    $("pv").textContent = $("pv2").textContent = f(this._num("pv"), "°");
    $("sp").textContent = $("sp2").textContent = f(this._num("sp"), "°");
    $("mv").textContent = $("mv2").textContent = f(this._num("mv"), "%");
    $("pb").textContent = f(this._num("pb"), "%");
    $("ir").textContent = f(this._num("ir"), " /min", 2);
    $("dt").textContent = f(this._num("dt"), " s", 0);
    $("rem").textContent = left;
    const dm = this._num("deadman");
    $("dm").textContent = st === "RUNNING" && dm !== null ? `${dm} s` : "–";
    for (const id of ["fault", "fault2"]) {
      $(id).classList.toggle("on", st === "FAULT");
      $(id).textContent = st === "FAULT" ? `⚠ FAULT: ${this._val("fault") || "unknown"}` : "";
    }
    $("clear").style.display = st === "FAULT" ? "" : "none";
    const err = this._val("error");
    if (err && err !== "unknown" && err !== "") this._msg(err);
    const busy = st === "RUNNING" || st === "PREFLIGHT";
    $("start").disabled = st !== "IDLE";
    $("abort").disabled = !busy;
    $("load").disabled = !!this._sent || busy || this._validate().errs.length > 0;
    this._markStep();
    this._renderChart();
  }

  // ---------- history + charts ----------
  _runStartMs() {
    const el = this._num("elapsed");
    return this._state() === "RUNNING" && el !== null ? Date.now() - el * 1000 : null;
  }
  async _fetchHistory() {
    if (this._fetching || !this._hass) return;
    this._fetching = true;
    this._lastFetch = Date.now();
    try {
      const recent = Date.now() - this._cfg.recent_minutes * 60000;
      const start = Math.min(this._runStartMs() ?? recent, recent);
      const keys = ["pv", "sp", "mv", "state"];
      const res = await this._hass.callWS({
        type: "history/history_during_period",
        start_time: new Date(start - 5000).toISOString(),
        end_time: new Date().toISOString(),
        entity_ids: keys.map((k) => this._cfg.ent[k]), minimal_response: true, no_attributes: true, significant_changes_only: false,
      });
      const hist = {};
      for (const k of keys) {
        hist[k] = (res[this._cfg.ent[k]] || []).map((p) => {
          const raw = p.s !== undefined ? p.s : p.state;
          return {
            t: p.lu !== undefined ? p.lu * 1000 : p.lc !== undefined ? p.lc * 1000 : Date.parse(p.last_updated),
            v: k === "state" ? raw : parseFloat(raw), // unavailable stays NaN: a gap, not a held value
          };
        }).filter((p) => Number.isFinite(p.t));
      }
      this._hist = hist;
    } catch (e) { /* charts still show the plan */ }
    this._fetching = false;
    this._renderChart();
  }
  // history plus the current value, sampled on a time grid
  _series(key, times) {
    const now = times[times.length - 1];
    const cur = key === "state" ? this._state() : this._num(key) ?? NaN;
    return sample([...this._hist[key], { t: now, v: cur }], times);
  }
  _grid(from, to) {
    const n = Math.max(2, Math.min(600, Math.round((to - from) / 2000)));
    return Array.from({ length: n + 1 }, (_, i) => (i === n ? to : from + ((to - from) * i) / n));
  }

  _renderChart() {
    if (!this._built || !this._hass) return;
    const now = Date.now();
    this._renderRun("run", 170, now);
    this._renderRun("run2", 190, now);
    this._renderRecent(now);
  }

  // whole run: SP is what happened up to now, then what the profile says
  _renderRun(id, H, now) {
    const svg = this.$(id);
    const L = 30, R = 328, B = H - 16;
    const run = this._runStartMs();
    const plan = this._plan && this._plan.length ? this._plan : null;
    let times = [], pvH = [], spH = [], nowM = null;
    if (run !== null) {
      times = this._grid(run, now);
      nowM = (now - run) / 60000;
      const mins = times.map((t) => (t - run) / 60000);
      pvH = this._series("pv", times).map((v, i) => [mins[i], v]);
      spH = this._series("sp", times).map((v, i) => [mins[i], v]);
    }
    const first = pvH.find(([, v]) => Number.isFinite(v));
    const t0 = first ? first[1] : this._num("pv") ?? this._cfg.min_sp;
    const pts = plan ? planPts(plan, t0) : [];
    const edit = this._preview();
    const pre = edit ? planPts(edit, t0) : [];
    this.shadowRoot.querySelectorAll(".pre").forEach((el) => { el.style.display = edit ? "" : "none"; });
    let ahead = pts;
    if (nowM !== null) {
      const i = pts.findIndex(([m]) => m > nowM);
      ahead = [];
      if (i > 0) {
        const [m0, c0] = pts[i - 1], [m1, c1] = pts[i];
        ahead = [[nowM, c0 + ((c1 - c0) * (nowM - m0)) / (m1 - m0)], ...pts.slice(i)];
      }
    }
    const all = [...pts, ...pre, ...pvH, ...spH].map((p) => p[1]).filter(Number.isFinite);
    if (!all.length) { svg.innerHTML = text(170, H / 2, "No profile loaded", "middle"); return; }
    const xEnd = Math.max(pts.length ? pts[pts.length - 1][0] : 0, pre.length ? pre[pre.length - 1][0] : 0, nowM ?? 0, 5);
    const step = niceStep(Math.max(...all) * 1.1, 4);
    const yMax = Math.ceil((Math.max(...all) * 1.05) / step) * step || step;
    const X = (m) => L + (m / xEnd) * (R - L);
    const Y = (c) => B - (c / yMax) * (B - 8);
    let g = "";
    for (let c = 0; c <= yMax; c += step) g += `<path d="M${L} ${Y(c)}H${R}" style="stroke:var(--divider-color)"/>` + text(L - 4, Y(c) + 3, c);
    const xStep = niceStep(xEnd, 5);
    for (let m = 0; m <= xEnd; m += xStep) g += text(X(m), H - 3, m + (m + xStep > xEnd ? " min" : ""), X(m) > R - 20 ? "end" : "middle");
    g += poly(pvH, X, Y, STYLE.pv);
    g += poly([...spH, ...ahead], X, Y, STYLE.sp);
    g += poly(pre, X, Y, STYLE.preview);
    if (nowM !== null) g += `<path d="M${X(nowM)} 6V${B}" style="stroke:var(--primary-text-color)" stroke-dasharray="1 3"/>` + text(X(nowM) + 3, 14, "now", "start");
    svg.innerHTML = g;
  }

  // P, I, D in % of output, estimated; only while the profile was running
  _terms(times, pv, sp) {
    const pb = this._num("pb");
    const none = times.map(() => NaN);
    if (!(pb > 0)) return { p: none, i: none };
    const band = (pb / 100) * this._cfg.pb_span;
    const mv = this._series("mv", times), state = this._series("state", times);
    const run = (i) => state[i] === "RUNNING";
    const p = times.map((_, i) => (run(i) ? (100 * (sp[i] - pv[i])) / band : NaN));
    // with Dt on, i is I and D together
    const integ = times.map((_, i) => (mv[i] > 0.5 && mv[i] < 99.5 ? mv[i] - p[i] : NaN));
    return { p, i: integ };
  }

  _renderRecent(now) {
    const svg = this.$("recent");
    const W = this._cfg.recent_minutes;
    const pb = this._num("pb");
    const dOn = this._num("dt") > 0;
    this.$("rtitle").textContent = `Last ${W} min: temperature °C (top), ${dOn ? "Out, P, I+D" : "Out, P, I"} % (bottom)`;
    this.$("pidnote").textContent = pb === null ? "P, I, D need the Pb, Ir and Dt sensors (update the firmware)."
      : pb === 0 ? "Pb is 0 (on/off control): there are no P, I, D terms."
      : dOn ? "Dt is above 0: I and D cannot be separated." : "";
    // two panels with their own axes; every line is named, with a sample of its pattern, in the right margin
    const L = 30, R = 290, H = 300, temp = { top: 8, bot: 134 }, out = { top: 156, bot: 282 };
    const times = this._grid(now - W * 60000, now);
    const pv = this._series("pv", times), sp = this._series("sp", times);
    const terms = { mv: this._series("mv", times), ...this._terms(times, pv, sp) };
    const temps = [...pv, ...sp].filter(Number.isFinite);
    const clamp = (v) => Math.max(-100, Math.min(200, v));
    const pct = [...terms.mv, ...terms.p, ...terms.i].filter(Number.isFinite).map(clamp);
    const X = (t) => L + ((t - times[0]) / (W * 60000)) * (R - L);
    let g = "";
    const xStep = niceStep(W, 3);
    for (let m = 0; m <= W; m += xStep) g += text(X(now - m * 60000), H - 4, m ? `-${m}` : "now", m ? "middle" : "end");
    const panel = (box, lo, hi, step, unit, series) => {
      const Y = (v) => box.bot - ((v - lo) / (hi - lo)) * (box.bot - box.top);
      for (let v = lo; v <= hi; v += step) g += `<path d="M${L} ${Y(v)}H${R}" style="stroke:var(--divider-color)"/>` + text(L - 4, Y(v) + 3, `${v}${unit}`);
      const ends = [];
      for (const [vals, label, st] of series) {
        g += poly(times.map((t, i) => [t, vals[i]]), X, Y, st);
        const last = vals[vals.length - 1];
        if (Number.isFinite(last)) ends.push({ label, st, y: Y(last) });
      }
      // spread the names so they do not sit on each other, keeping them inside the panel
      ends.sort((a, b) => a.y - b.y);
      ends.forEach((e, i) => { e.ty = Math.max(e.y, i ? ends[i - 1].ty + 13 : box.top); });
      for (let i = ends.length - 1; i >= 0; i--) ends[i].ty = Math.min(ends[i].ty, i < ends.length - 1 ? ends[i + 1].ty - 13 : box.bot);
      for (const e of ends) g += `<path d="M${R + 3} ${e.ty}h18" fill="none" ${e.st}/>` + text(R + 24, e.ty + 3, e.label, "start", "var(--primary-text-color)");
    };
    if (temps.length) {
      const lo0 = Math.min(...temps), hi0 = Math.max(...temps), span = Math.max(hi0 - lo0, 10);
      const low = Math.max(Math.min(0, lo0), lo0 - span * 0.1), step = niceStep(hi0 + span * 0.05 - low, 4);
      const lo = Math.floor(low / step) * step, hi = Math.ceil((hi0 + span * 0.05) / step) * step;
      panel(temp, lo, hi, step, "", [[pv, "PV", STYLE.pv], [sp, "SP", STYLE.sp]]);
    } else g += text(170, H / 2, "No data yet", "middle");
    if (pct.length) {
      const lo = Math.min(0, Math.floor(Math.min(...pct) / 50) * 50), hi = Math.max(100, Math.ceil(Math.max(...pct) / 50) * 50);
      panel(out, lo, hi, niceStep(hi - lo, 4), "%", [[terms.mv.map(clamp), "Out", STYLE.mv], [terms.p.map(clamp), "P", STYLE.p], [terms.i.map(clamp), dOn ? "I+D" : "I", STYLE.i]]);
    }
    svg.innerHTML = g;
  }
}

if (!customElements.get("n1050-profile-card")) customElements.define("n1050-profile-card", N1050ProfileCard);
window.customCards = window.customCards || [];
window.customCards.push({ type: "n1050-profile-card", name: "N1050 profile card", description: "Profile editor, chart and controls for the N1050 oven" });
