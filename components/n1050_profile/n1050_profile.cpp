#include "n1050_profile.h"
#include <cmath>
#include <cstdio>
#include "esphome/core/log.h"

namespace esphome::n1050_profile {

static const char *const TAG = "n1050_profile";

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
        if (rearm_ == 0) {
          write_reg_(REG_RUN, 0);
          write_reg_(REG_RUN, 1);
        } else {
          write_reg_(REG_T1, (int16_t) cfg_.deadman_s);
        }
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

void N1050Profile::begin_preflight_() {
  // Order matters: dP.Po first (it sets how the x10 values below are read), SP to min and RUN off before the
  // timer config, RUN=1 last (t.Str = RUN starts T1 when RUN turns on).
  std::vector<RegOp> ops = {
      {REG_RUN, 0, "RUN=0"},
      {REG_DP_PO, 2, "dP.Po"},
      {REG_SP_HL, (int16_t) lroundf(cfg_.hard_max_c * VALUE_SCALE), "SP.HL"},
      {REG_OUT4, 2, "out4=A1"},
      {REG_FU_A1, 2, "Fu.A1=Hi"},
      {REG_SP_A1, (int16_t) lroundf(alarm_c_ * VALUE_SCALE), "SP.A1"},
      {REG_HY_A1, (int16_t) lroundf(alarm_hyst_ * VALUE_SCALE), "HY.A1"},
      {REG_LBDT, (int16_t) lbdt_, "LBDT"},
      {REG_T_TB, 0, "t.tb=MM:SS"},
      {REG_T1, (int16_t) cfg_.deadman_s, "t1"},
      {REG_T2, 0, "t2"},
      {REG_T_STR, 3, "t.Str=RUN"},
      {REG_T_RUN, 0, "t.RUN=off"},
      {REG_SP, (int16_t) lroundf(cfg_.min_sp_c * VALUE_SCALE), "SP=min"},
      {REG_RUN, 1, "RUN=1"},
  };
  job_id_++;
  const uint32_t id = job_id_;
  job_active_ = true;
  job_failed_ = false;
  job_why_.clear();
  job_pending_ = (int) ops.size();
  job_deadline_ms_ = millis() + 15000;
  for (auto &op : ops) write_reg_(op.reg, op.value);
  // Read every register back after all writes are queued (FIFO). A clamped or dropped write shows as a mismatch.
  for (auto &op : ops) {
    RegOp o = op;
    ctrl_->queue_command(modbus_controller::ModbusCommandItem::create_read_command(
        ctrl_, modbus::EntityType::HOLDING, o.reg, 1,
        [this, id, o](modbus::EntityType, uint16_t, std::span<const uint8_t> data) {
          if (id != job_id_ || !job_active_) return;
          job_pending_--;
          int16_t got = data.size() >= 2 ? (int16_t) ((data[0] << 8) | data[1]) : (int16_t) 0x7FFF;
          // RUN read-back: the first RUN=0 entry is only a write; verify it just does not error.
          bool is_first_run = (o.reg == REG_RUN && o.value == 0);
          if (!is_first_run && got != o.value && !job_failed_) {
            job_failed_ = true;
            char buf[96];
            snprintf(buf, sizeof buf, "%s: wrote %d read %d", o.name, (int) o.value, (int) got);
            job_why_ = buf;
          }
        }));
  }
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

  if (job_active_) {
    if (job_failed_) finish_preflight_(false, job_why_);
    else if (job_pending_ <= 0) finish_preflight_(true, "");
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
