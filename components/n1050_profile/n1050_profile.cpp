#include "n1050_profile.h"
#include <cmath>
#include <cstdio>
#include "esphome/core/log.h"

namespace esphome::n1050_profile {

static const char *const TAG = "n1050_profile";
static const uint32_t REARM_GAP_MS = 500;
static const uint32_t REARM_AUTO_MS = 1000;

void N1050Profile::dump_config() {
  ESP_LOGCONFIG(TAG, "N1050 profile controller");
  ESP_LOGCONFIG(TAG, "  hard max %.1f C, min SP %.1f C, alarm %.1f C, deadman T1 %d s, rearm %s", cfg_.hard_max_c,
                cfg_.min_sp_c, alarm_c_, cfg_.deadman_s, rearm_ == 0 ? "run_toggle" : "t1_write");
}

void N1050Profile::setup() {
  engine_ = new n1050::Engine(cfg_);
  // Freshness of Modbus data: stamp every status-word-2 publish (polled every update_interval).
  status2_->add_on_state_callback([this](float v) {
    if (!std::isnan(v)) last_good_read_ms_ = millis();
  });
  pref_ = global_preferences->make_preference<StoredProfile>(fnv1_hash("n1050_profile_v1"));
  StoredProfile sp{};
  if (pref_.load(&sp) && sp.n > 0 && sp.n <= n1050::MAX_STEPS) {
    std::vector<n1050::Step> v(sp.steps, sp.steps + sp.n);
    std::string err = engine_->load(v);
    if (!err.empty()) ESP_LOGW(TAG, "stored profile rejected: %s", err.c_str());
  }
  // A reboot never resumes: the engine starts IDLE.
}

n1050::Observation N1050Profile::observe_() const {
  n1050::Observation o{};
  o.now_ms = millis();
  o.last_good_read_ms = last_good_read_ms_;
  // Fail-safe on missing data: NaN PV reads as over-temperature, NaN status as error flags.
  o.pv_c = std::isnan(pv_->state) ? INFINITY : pv_->state;
  o.sp_readback_c = std::isnan(sp_->state) ? -1000.0f : sp_->state;
  o.run_flag = !std::isnan(status2_->state) && (((uint16_t) status2_->state) & 0x2);
  o.status3 = std::isnan(status3_->state) ? 0xFFFF : (uint16_t) status3_->state;
  return o;
}

void N1050Profile::write_reg_(uint16_t reg, int16_t value) {
  ctrl_->queue_command(modbus_controller::ModbusCommandItem::create_write_single_command(ctrl_, reg, (uint16_t) value));
}

void N1050Profile::exec_(const std::vector<n1050::Action> &acts) {
  using n1050::ActionType;
  // Safety first: RUN=0 goes out before anything else.
  for (auto &a : acts)
    if (a.type == ActionType::WRITE_RUN && a.value == 0) write_reg_(REG_RUN, 0);
  for (auto &a : acts) {
    switch (a.type) {
      case ActionType::WRITE_SP:
        write_reg_(REG_SP, (int16_t) lroundf(a.value * VALUE_SCALE));
        break;
      case ActionType::WRITE_RUN:
        if (a.value != 0) write_reg_(REG_RUN, 1);
        break;
      case ActionType::REARM:
        if (rearm_ != 0) {
          write_reg_(REG_T1, (int16_t) cfg_.deadman_s);
          break;
        }
        // T1 restarts only if RUN stays off for a moment (bench 2026-12-22: 0.3 s works, back to back does not).
        // A RUN toggle also resets the PID integrator; going through manual mode keeps it (bumpless return).
        // The state checks drop the later writes if an abort or fault lands in the gap.
        if (pb_ > 0) write_reg_(REG_CTR, 0);
        write_reg_(REG_RUN, 0);
        this->set_timeout("rearm", REARM_GAP_MS, [this]() {
          if (engine_->state() == n1050::State::RUNNING) write_reg_(REG_RUN, 1);
        });
        if (pb_ > 0)
          this->set_timeout("rearm_auto", REARM_GAP_MS + REARM_AUTO_MS, [this]() {
            if (engine_->state() == n1050::State::RUNNING) write_reg_(REG_CTR, 1);
          });
        break;
      case ActionType::PREFLIGHT:
        begin_preflight_();
        break;
    }
  }
}

void N1050Profile::cancel_preflight_() {
  job_active_ = false;
  job_id_++;
}

// Every setting that can change what the controller does, written on every start. Nothing is assumed from an
// earlier power cycle or the front panel. Not written: comms (78-80, proven by the link itself), calibration,
// password, display-only items and the ramp/soak tables (E.Pr = 0 keeps them off). Order matters: RUN=0, then input
// type and dP.Po (they set ranges and scaling), SP limits before anything bounded by them.
std::vector<RegOp> N1050Profile::settings_() const {
  auto x10 = [](float v) { return (int16_t) lroundf(v * VALUE_SCALE); };
  return {
      {84, 0, "RUN=0"},
      {71, (int16_t) tc_type_, "type"},
      {72, 0, "unit=C"},
      {73, 2, "dP.Po"},
      {74, (int16_t) filter_, "FLtr"},
      {77, 0, "oFFS"},
      {75, 0, "SP.LL"},
      {76, x10(cfg_.hard_max_c), "SP.HL"},
      {19, 0, "Atun=off"},
      {18, 0, "Act=reverse"},
      {22, x10(pb_), "Pb"},
      {20, (int16_t) lroundf(ir_ * 100.0f), "ir"},
      {21, (int16_t) dt_, "dt"},
      {23, x10(ct_), "Ct"},
      {25, x10(hyst_), "HYSt"},
      {26, 0, "SFSt=off"},
      {86, 1, "Ctr=auto"},
      {87, 0, "Ctr.E=off"},
      {85, 1, "RUN.E=on"},  // panel can still stop it
      {34, 0, "iE.ou=0%"},
      {27, 0, "ou.LL=0%"},
      {28, 1000, "ou.HL=100%"},  // output limit: 0 here would silently disable heat
      {35, (int16_t) lbdt_, "LBDT"},
      {30, 1, "out1=control"},
      {31, 0, "out2=off"},
      {32, 0, "out3=off"},
      {33, 2, "out4=A1"},
      {39, 2, "Fu.A1=Hi"},
      {43, x10(alarm_c_), "SP.A1"},
      {51, x10(alarm_hyst_), "HY.A1"},
      {55, 0, "bL.A1=off"},
      {47, 0, "SP1.E=off"},
      {40, 0, "Fu.A2=off"},
      {56, 0, "bL.A2=off"},
      {48, 0, "SP2.E=off"},
      {103, 0, "H.PrG=off"},
      {119, 0, "E.Pr=none"},
      {120, 3, "Pr.R=off"},  // never resume a program after a power cut
      {92, 0, "t.tb=MM:SS"},
      {95, (int16_t) cfg_.deadman_s, "t1"},
      {96, 0, "t2"},
      {97, 0, "t1.E=off"},
      {99, 0, "t.End"},
      {98, 3, "t.Str=RUN"},
      {101, 0, "t.RUN=off"},
      {0, x10(cfg_.min_sp_c), "SP=min"},
  };
}

void N1050Profile::begin_preflight_() {
  job_id_++;
  job_active_ = true;
  job_failed_ = false;
  job_phase_ = 0;
  job_why_.clear();
  const auto ops = settings_();
  job_pending_ = (int) ops.size();
  job_deadline_ms_ = millis() + 20000;
  for (auto &op : ops) write_verified_(op);
}

// One write followed directly by its read-back. A clamped, rejected or dropped write shows as a mismatch.
// Interleaving keeps replies flowing, so the freshness gate is not starved while the queue is busy.
void N1050Profile::write_verified_(const RegOp &o) {
  write_reg_(o.reg, o.value);
  verify_(o);
}

void N1050Profile::verify_(const RegOp &o) {
  const uint32_t id = job_id_;
  ctrl_->queue_command(modbus_controller::ModbusCommandItem::create_read_command(
      ctrl_, modbus::EntityType::HOLDING, o.reg, 1,
      [this, id, o](modbus::EntityType, uint16_t, std::span<const uint8_t> data) {
        if (data.size() >= 2) last_good_read_ms_ = millis();
        if (id != job_id_ || !job_active_) return;
        job_pending_--;
        int16_t got = data.size() >= 2 ? (int16_t) ((data[0] << 8) | data[1]) : (int16_t) 0x7FFF;
        if (got != o.value && !job_failed_) {
          job_failed_ = true;
          char buf[96];
          snprintf(buf, sizeof buf, "%s: wrote %d read %d", o.name, (int) o.value, (int) got);
          job_why_ = buf;
        }
      }));
}

void N1050Profile::finish_preflight_(bool ok, const std::string &why) {
  job_active_ = false;
  job_id_++;
  n1050::Observation o = observe_();
  engine_->preflight_done(ok, why, o);
  if (!ok) {
    // Leave the controller safe.
    write_reg_(REG_RUN, 0);
    write_reg_(REG_SP, (int16_t) lroundf(cfg_.min_sp_c * VALUE_SCALE));
    ESP_LOGE(TAG, "preflight failed: %s", why.c_str());
  } else {
    ESP_LOGI(TAG, "preflight ok, running profile");
  }
}

void N1050Profile::loop() {
  uint32_t now = millis();
  if (now - last_tick_ms_ < 1000) return;
  last_tick_ms_ = now;

  // A gate fault during preflight drops the job, so RUN=1 is never queued after it.
  if (job_active_ && engine_->state() != n1050::State::PREFLIGHT) cancel_preflight_();
  if (job_active_) {
    if (job_failed_) finish_preflight_(false, job_why_);
    else if (job_pending_ <= 0 && job_phase_ == 0) {
      // Second pass, reads only: catches a later write having changed an earlier setting.
      job_phase_ = 1;
      const auto ops = settings_();
      job_pending_ = (int) ops.size();
      for (auto &op : ops) verify_(op);
    } else if (job_pending_ <= 0 && job_phase_ == 1) {
      job_phase_ = 2;
      job_pending_ = 1;
      write_verified_({REG_RUN, 1, "RUN=1"});
    } else if (job_pending_ <= 0) finish_preflight_(true, "");
    else if ((int32_t) (now - job_deadline_ms_) > 0) finish_preflight_(false, "read-back timeout");
  }
  std::vector<n1050::Action> acts;
  engine_->tick(observe_(), acts);
  if (!acts.empty()) exec_(acts);
}

void N1050Profile::save_() {
  StoredProfile sp{};
  const auto &s = engine_->steps();
  sp.n = (uint8_t) s.size();
  for (size_t i = 0; i < s.size() && i < n1050::MAX_STEPS; i++) sp.steps[i] = s[i];
  pref_.save(&sp);
}

void N1050Profile::load_profile(const std::vector<float> &targets, const std::vector<int32_t> &ramp_s,
                                const std::vector<int32_t> &hold_s) {
  if (targets.size() != ramp_s.size() || targets.size() != hold_s.size()) {
    load_error_ = "array lengths differ";
    ESP_LOGW(TAG, "load rejected: %s", load_error_.c_str());
    return;
  }
  std::vector<n1050::Step> v;
  for (size_t i = 0; i < targets.size(); i++) v.push_back({targets[i], (int) ramp_s[i], (int) hold_s[i]});
  load_error_ = engine_->load(v);
  if (load_error_.empty()) {
    save_();
    ESP_LOGI(TAG, "profile loaded: %u steps, %d s", (unsigned) v.size(), engine_->total_s());
  } else {
    ESP_LOGW(TAG, "load rejected: %s", load_error_.c_str());
  }
}

void N1050Profile::start() {
  std::vector<n1050::Action> acts;
  std::string err;
  if (!engine_->start(millis(), acts, &err)) {
    load_error_ = "start refused: " + err;
    ESP_LOGW(TAG, "%s", load_error_.c_str());
    return;
  }
  load_error_.clear();
  exec_(acts);
}

void N1050Profile::abort() {
  cancel_preflight_();
  std::vector<n1050::Action> acts;
  engine_->abort(acts);
  exec_(acts);
}

void N1050Profile::clear_fault() { engine_->clear_fault(); }

#ifdef USE_N1050_DEBUG
// Reply format: "#seq reg=value ..."; "#seq pending" stays if the N1050 rejected the request (see the log).
void N1050Profile::debug_read(int reg, int count) {
  const uint32_t seq = ++debug_seq_;
  if (reg < 0 || reg > 0xFFFF || count < 1 || count > 16) {
    debug_reply_ = "#" + std::to_string(seq) + " bad request";
    return;
  }
  debug_reply_ = "#" + std::to_string(seq) + " pending";
  ctrl_->queue_command(modbus_controller::ModbusCommandItem::create_read_command(
      ctrl_, modbus::EntityType::HOLDING, (uint16_t) reg, (uint16_t) count,
      [this, seq, reg](modbus::EntityType, uint16_t, std::span<const uint8_t> data) {
        if (seq != debug_seq_) return;
        std::string s = "#" + std::to_string(seq);
        for (size_t i = 0; i + 1 < data.size(); i += 2)
          s += " " + std::to_string(reg + (int) (i / 2)) + "=" + std::to_string((int16_t) ((data[i] << 8) | data[i + 1]));
        debug_reply_ = s;
        ESP_LOGI(TAG, "debug %s", s.c_str());
      }));
}

void N1050Profile::debug_write(int reg, int value) {
  if (reg < 0 || reg > 0xFFFF || value < -32768 || value > 32767) {
    debug_reply_ = "#" + std::to_string(++debug_seq_) + " bad request";
    return;
  }
  ESP_LOGW(TAG, "debug write reg %d = %d", reg, value);
  write_reg_((uint16_t) reg, (int16_t) value);
  debug_read(reg, 1);  // read back: a rejected or clamped write shows here
}
#endif

std::string N1050Profile::phase_text() const {
  switch (engine_->phase()) {
    case n1050::Phase::RAMP: return "RAMP";
    case n1050::Phase::HOLD: return "HOLD";
    default: return "-";
  }
}

std::string N1050Profile::profile_text() const {
  std::string s;
  char b[48];
  for (auto &st : engine_->steps()) {
    snprintf(b, sizeof b, "%s%g:%d:%d", s.empty() ? "" : ";", st.target_c, st.ramp_s, st.hold_s);
    s += b;
  }
  return s;
}

}  // namespace esphome::n1050_profile
