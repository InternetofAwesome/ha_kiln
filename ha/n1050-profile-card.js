/* N1050 profile card: Lovelace custom card, single file, no build, no external libs.
 *
 * resources:  - url: /local/n1050-profile-card.js   type: module
 * card:
 *   type: custom:n1050-profile-card
 *   node: n1050_oven          # ESPHome node name with '-' as '_' (services esphome.<node>_start ...)
 *   hard_max: 750             # must match the firmware (n1050-oven.yaml)
 *   min_sp: 20
 *   # optional: entity_prefix: n1050_oven   (default = node)
 *   # optional: entities: {pv: sensor.x, sp: sensor.y, ...}
 *   # optional: history_minutes: 30  (history shown while idle)
 *
 * Series are told apart by dash and weight (plan dashed, SP thin, PV thick); colours are from
 * the colourblind-safe palette #E69F00 / #56B4E9 and never carry meaning alone.
 */
const MAX_STEPS = 32;
const MAX_TOTAL_S = 12 * 3600;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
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
    this._hist = { pv: [], sp: [] };
    this._lastFetch = 0;
    this._fetching = false;
    this._unsub = null;
    this._deviceProfile = "";
    this._built = false;
  }

  setConfig(cfg) {
    if (!cfg.node) throw new Error("node is required (ESPHome node name, '-' as '_')");
    const p = cfg.entity_prefix || cfg.node;
    const e = (domain, name) => `${domain}.${p}_${name}`;
    this._cfg = {
      hard_max: 750,
      min_sp: 20,
      history_minutes: 30,
      ...cfg,
      ent: {
        pv: e("sensor", "pv"), sp: e("sensor", "sp"), mv: e("sensor", "mv"),
        state: e("sensor", "profile_state"), phase: e("sensor", "profile_phase"),
        fault: e("sensor", "fault_reason"), error: e("sensor", "last_error"),
        profile: e("sensor", "profile"), step: e("sensor", "step"),
        elapsed: e("sensor", "elapsed"), remaining: e("sensor", "remaining"),
        deadman: e("sensor", "deadman_expiry"),
        ...(cfg.entities || {}),
      },
    };
    if (!this._built) this._build();
  }

  getCardSize() { return 9; }

  set hass(h) {
    const first = !this._hass;
    this._hass = h;
    if (!this._cfg) return;
    if (first) this._subscribe();
    this._syncProfile(this._val("profile"));
    this._renderLive();
    const now = Date.now();
    if (now - this._lastFetch > 10000) this._fetchHistory();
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
    if (text === undefined || text === this._deviceProfile) return;
    this._deviceProfile = text;
    this._plan = this._parse(text);
    if (!this._dirty && this._plan && this._plan.length) { this._rows = this._plan.map((x) => ({ ...x })); this._renderTable(); }
    this._renderChart();
  }
  _subscribe() {
    const conn = this._hass.connection;
    if (!conn || !conn.subscribeEvents) return;
    this._unsub = conn.subscribeEvents((ev) => {
      const text = ev && ev.data && ev.data.profile;
      if (typeof text === "string") this._syncProfile(text);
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
      if (![x.t, x.r, x.h].every(Number.isFinite)) { errs.push(`Step ${i + 1}: enter numbers.`); bad.add(`${i}t`); return; }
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
:host{display:block}
.card{background:#000;color:#fff;border:1px solid #444;border-radius:12px;padding:16px;font:14px system-ui,sans-serif}
.top{display:flex;gap:16px;align-items:flex-end;flex-wrap:wrap}
.state{font-size:44px;font-weight:700;letter-spacing:.04em;line-height:1.1}
.sub{color:#9a9a9a}.stat{min-width:84px}.stat small{display:block;color:#9a9a9a}
.big{font-size:30px;font-variant-numeric:tabular-nums}
.fault{display:none;margin:12px 0;padding:10px 12px;border:3px double #fff;font-size:18px;font-weight:700}
.fault.on{display:block}
svg.chart{width:100%;height:auto;display:block;margin:12px 0;background:#0a0a0a;border:1px solid #444}
.legend{display:flex;gap:18px;flex-wrap:wrap;color:#9a9a9a;font-size:12px}
.legend svg{width:44px;height:10px;margin-right:6px;vertical-align:middle}
table{width:100%;border-collapse:collapse;margin-top:10px}
th,td{padding:4px 6px;text-align:left;border-bottom:1px solid #444}
th{color:#9a9a9a;font-weight:500;font-size:12px}
input{width:76px;background:#000;color:#fff;border:1px solid #9a9a9a;border-radius:4px;padding:4px;font:inherit}
input.bad{border:2px solid #fff;outline:2px dashed #E69F00}
button{background:#000;color:#fff;border:2px solid #fff;border-radius:6px;padding:8px 14px;font:inherit;cursor:pointer}
button:disabled{opacity:.4;cursor:not-allowed}
button.pri{background:#fff;color:#000;font-weight:700}
button.stop{border-style:dashed;font-weight:700}
button.sm{padding:2px 8px;border-width:1px}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:center}
.note{color:#9a9a9a;font-size:12px;margin-top:8px}
.errs{color:#fff;font-size:13px;margin-top:8px}
dialog{background:#000;color:#fff;border:3px double #fff;border-radius:8px;padding:18px;max-width:380px}
dialog::backdrop{background:rgba(0,0,0,.7)}
</style>
<div class="card">
  <div class="top">
    <div><div class="sub">N1050 oven</div><div class="state" id="state"></div><div class="sub" id="stepinfo"></div></div>
    <div class="stat"><small>PV</small><span class="big" id="pv"></span></div>
    <div class="stat"><small>SP</small><span class="big" id="sp"></span></div>
    <div class="stat"><small>Output</small><span class="big" id="mv"></span></div>
    <div class="stat"><small>Remaining</small><span class="big" id="rem"></span></div>
    <div class="stat"><small>Deadman</small><span class="big" id="dm"></span></div>
  </div>
  <div class="fault" id="fault"></div>
  <svg class="chart" id="chart" viewBox="0 0 700 300" role="img" aria-label="Temperature versus time"></svg>
  <div class="legend">
    <span><svg viewBox="0 0 44 10"><line x1="0" y1="5" x2="44" y2="5" stroke="#E69F00" stroke-width="2" stroke-dasharray="8 5"/></svg>Plan (dashed)</span>
    <span><svg viewBox="0 0 44 10"><line x1="0" y1="5" x2="44" y2="5" stroke="#fff" stroke-width="1"/></svg>SP (thin)</span>
    <span><svg viewBox="0 0 44 10"><line x1="0" y1="5" x2="44" y2="5" stroke="#56B4E9" stroke-width="4"/></svg>PV (thick)</span>
  </div>
  <table><thead><tr><th>#</th><th>Target °C</th><th>Ramp min</th><th>Hold min</th><th></th></tr></thead><tbody id="rows"></tbody></table>
  <div class="errs" id="errs"></div>
  <div class="note" id="info"></div>
  <div class="row">
    <button class="sm" id="add">+ Add step</button><span style="flex:1"></span>
    <button id="load">Load</button><button class="pri" id="start">▶ Start</button>
    <button class="stop" id="abort">■ Abort</button><button id="clear">Clear fault</button>
  </div>
  <div class="note" id="msg"></div>
</div>
<dialog id="dlg"><div id="dt" style="font-size:20px;font-weight:700"></div><p id="dmsg"></p>
  <div class="row"><button id="dno">Cancel</button><button class="pri" id="dyes"></button></div></dialog>`;
    const $ = (id) => this.shadowRoot.getElementById(id);
    this.$ = $;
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
    $("dt").textContent = `Confirm: ${action}`;
    $("dmsg").innerHTML = html;
    $("dyes").textContent = action;
    $("dyes").onclick = () => { $("dlg").close(); fn(); };
    $("dlg").showModal();
  }

  _confirmStart() {
    const plan = this._plan;
    if (!plan || !plan.length) { this._msg("Load a profile first."); return; }
    if (this._dirty) { this._msg("Edits are not loaded yet: press Load first (or reload the page to discard)."); return; }
    const total = plan.reduce((a, x) => a + x.r * 60 + x.h * 60, 0);
    const peak = Math.max(...plan.map((x) => x.t));
    this._confirm("Start", `Start the oven? Heat will be applied.<br>${plan.length} steps, ${fmtT(total)}, peak ${peak}°C.`,
      () => this._svc("start"));
  }

  async _load() {
    const v = this._validate();
    if (v.errs.length) { this._renderTable(); return; }
    try {
      await this._svc("load_profile", this._payload());
      this._dirty = false;
      this._msg("Sent. The device confirms by updating the plan above; check 'Last error' if it does not.");
    } catch (e) { this._msg(`Load failed: ${e.message || e}`); }
  }
  _msg(t) { this.$("msg").textContent = t; }

  _renderTable() {
    const $ = this.$;
    const v = this._validate();
    const tb = $("rows");
    tb.innerHTML = "";
    this._rows.forEach((x, i) => {
      const tr = document.createElement("tr");
      const cell = (k, val) => `<td><input data-i="${i}" data-k="${k}" type="number" step="any" value="${esc(val)}" class="${v.bad.has(`${i}${k}`) ? "bad" : ""}"></td>`;
      tr.innerHTML = `<td>${i + 1}</td>${cell("t", x.t)}${cell("r", x.r)}${cell("h", x.h)}
        <td><button class="sm" data-a="up" data-i="${i}">↑</button> <button class="sm" data-a="dn" data-i="${i}">↓</button> <button class="sm" data-a="rm" data-i="${i}">×</button></td>`;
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
  }

  _refreshValidation() {
    const v = this._validate();
    const $ = this.$;
    this.shadowRoot.querySelectorAll("#rows input").forEach((el) => {
      el.classList.toggle("bad", v.bad.has(`${el.dataset.i}${el.dataset.k}`));
    });
    $("errs").innerHTML = v.errs.map((e) => `⚠ ${esc(e)}`).join("<br>");
    $("info").textContent = `${this._rows.length} of ${MAX_STEPS} steps · ${fmtT(v.total)} of 12:00:00 · hard max ${this._cfg.hard_max}°C` + (this._dirty ? " · edited, not loaded" : "");
    $("load").disabled = v.errs.length > 0;
  }

  _renderLive() {
    if (!this._built || !this._hass) return;
    const $ = this.$;
    const st = this._state();
    const icon = { RUNNING: "▶", PREFLIGHT: "⌛", IDLE: "■", DONE: "✓", FAULT: "⚠" }[st] || "?";
    $("state").textContent = `${icon} ${st}`;
    const step = this._num("step"), phase = this._val("phase");
    const n = this._plan ? this._plan.length : 0;
    $("stepinfo").textContent = st === "RUNNING" && step ? `Step ${step} of ${n} · ${phase}` : "";
    const f1 = (v, u) => (v === null ? "–" : `${v.toFixed(1)}${u}`);
    $("pv").textContent = f1(this._num("pv"), "°");
    $("sp").textContent = f1(this._num("sp"), "°");
    $("mv").textContent = f1(this._num("mv"), "%");
    const rem = this._num("remaining");
    $("rem").textContent = st === "RUNNING" && rem !== null ? fmtT(rem) : "–";
    const dm = this._num("deadman");
    $("dm").textContent = st === "RUNNING" && dm !== null ? `${dm} s` : "–";
    const fa = $("fault");
    const reason = this._val("fault");
    fa.classList.toggle("on", st === "FAULT");
    if (st === "FAULT") fa.textContent = `⚠ FAULT: ${reason || "unknown"}`;
    const err = this._val("error");
    if (err && err !== "unknown" && err !== "") this._msg(err);
    const busy = st === "RUNNING" || st === "PREFLIGHT";
    $("start").disabled = st !== "IDLE";
    $("abort").disabled = !busy;
    $("clear").disabled = st !== "FAULT";
    $("load").disabled = busy || this._validate().errs.length > 0;
    this._renderChart();
  }

  // ---------- history + chart ----------
  _runStartMs() {
    const st = this._state();
    const el = this._num("elapsed");
    if ((st === "RUNNING") && el !== null) return Date.now() - el * 1000;
    return null;
  }
  async _fetchHistory() {
    if (this._fetching || !this._hass) return;
    this._fetching = true;
    this._lastFetch = Date.now();
    try {
      const start = this._runStartMs() ?? Date.now() - this._cfg.history_minutes * 60000;
      const ids = [this._cfg.ent.pv, this._cfg.ent.sp];
      const res = await this._hass.callWS({
        type: "history/history_during_period",
        start_time: new Date(start - 5000).toISOString(),
        end_time: new Date().toISOString(),
        entity_ids: ids, minimal_response: true, no_attributes: true, significant_changes_only: false,
      });
      const conv = (id) => (res[id] || []).map((p) => ({
        t: (p.lu !== undefined ? p.lu * 1000 : new Date(p.last_updated || p.lc * 1000).getTime()),
        v: parseFloat(p.s !== undefined ? p.s : p.state),
      })).filter((p) => Number.isFinite(p.v) && Number.isFinite(p.t));
      this._hist = { pv: conv(ids[0]), sp: conv(ids[1]), start };
    } catch (e) { /* chart still shows plan and current values */ }
    this._fetching = false;
    this._renderChart();
  }

  _renderChart() {
    if (!this._built) return;
    const svg = this.$("chart");
    const W = 700, H = 300, L = 50, R = 690, T = 20, B = 260;
    const run = this._runStartMs();
    const t0 = run ?? (this._hist.start || Date.now() - this._cfg.history_minutes * 60000);
    const now = Date.now();
    const mins = (ms) => (ms - t0) / 60000;

    // planned curve (minutes from run start); ramp origin = first PV sample or current PV
    const pts = [];
    let planEnd = 0;
    const pv0 = (this._hist.pv[0] && this._hist.pv[0].v) ?? this._num("pv") ?? this._cfg.min_sp;
    if (this._plan && this._plan.length) {
      let t = 0, from = pv0;
      pts.push([0, from]);
      for (const s of this._plan) {
        t += s.r; pts.push([t, s.t]);
        t += s.h; pts.push([t, s.t]);
        from = s.t;
      }
      planEnd = t;
    }
    const tEnd = Math.max(planEnd, mins(now), 5) * 1.03;
    const tMax = this._cfg.hard_max * 1.1;
    const X = (m) => L + (m / tEnd) * (R - L);
    const Y = (c) => B - ((c - 0) / tMax) * (B - T);
    const line = (arr, attrs) => {
      const p = arr.filter(([m]) => m >= -0.1).map(([m, c]) => `${X(m).toFixed(1)},${Y(c).toFixed(1)}`).join(" ");
      return p ? `<polyline fill="none" points="${p}" ${attrs}/>` : "";
    };
    let g = `<g stroke="#333"><line x1="${L}" y1="${T}" x2="${L}" y2="${B}"/><line x1="${L}" y1="${B}" x2="${R}" y2="${B}"/></g>`;
    const yStep = tMax > 400 ? 100 : 50;
    for (let c = 0; c <= tMax; c += yStep)
      g += `<line x1="${L}" y1="${Y(c)}" x2="${R}" y2="${Y(c)}" stroke="#333" stroke-dasharray="2 6"/><text x="${L - 6}" y="${Y(c) + 4}" fill="#9a9a9a" font-size="11" text-anchor="end">${c}</text>`;
    const xs = tEnd > 120 ? 30 : tEnd > 40 ? 10 : 5;
    for (let m = 0; m <= tEnd; m += xs)
      g += `<text x="${X(m)}" y="${B + 18}" fill="#9a9a9a" font-size="11" text-anchor="middle">${m}${m + xs > tEnd ? " min" : ""}</text>`;
    g += `<line x1="${L}" y1="${Y(this._cfg.hard_max)}" x2="${R}" y2="${Y(this._cfg.hard_max)}" stroke="#fff" stroke-dasharray="1 4"/>`
      + `<text x="${R - 2}" y="${Y(this._cfg.hard_max) - 5}" fill="#fff" font-size="11" text-anchor="end">hard max ${this._cfg.hard_max}°</text>`;
    g += line(pts, 'stroke="#E69F00" stroke-width="2" stroke-dasharray="8 5"');
    const hist = (a) => a.map((p) => [mins(p.t), p.v]);
    const spH = hist(this._hist.sp), pvH = hist(this._hist.pv);
    const sp = this._num("sp"), pv = this._num("pv");
    if (sp !== null) spH.push([mins(now), sp]);
    if (pv !== null) pvH.push([mins(now), pv]);
    g += line(spH, 'stroke="#fff" stroke-width="1"');
    g += line(pvH, 'stroke="#56B4E9" stroke-width="4"');
    if (run !== null) g += `<line x1="${X(mins(now))}" y1="${T}" x2="${X(mins(now))}" y2="${B}" stroke="#fff" stroke-dasharray="1 3"/><text x="${X(mins(now)) + 4}" y="${T + 12}" fill="#fff" font-size="11">now</text>`;
    svg.innerHTML = g;
  }
}

if (!customElements.get("n1050-profile-card")) customElements.define("n1050-profile-card", N1050ProfileCard);
window.customCards = window.customCards || [];
window.customCards.push({ type: "n1050-profile-card", name: "N1050 profile card", description: "Profile editor, chart and controls for the N1050 oven" });
