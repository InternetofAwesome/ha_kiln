#pragma once
#include "esphome/core/defines.h"
#include <string>
#include <vector>
#include "esphome/core/component.h"
#include "esphome/core/preferences.h"
#include "esphome/components/modbus_controller/modbus_controller.h"
#include "esphome/components/sensor/sensor.h"
#include "engine.h"

namespace esphome::n1050_profile {

// N1050 register map (zero-based, manual section 14.3). SP/alarm values are x10 with dP.Po = 2.
constexpr float VALUE_SCALE = 10.0f;  // single place for the SP scaling assumption (bench test 4)
constexpr uint16_t REG_SP = 0, REG_RUN = 84, REG_CTR = 86, REG_T1 = 95;

struct RegOp {
  uint16_t reg;
  int16_t value;
  const char *name;
};

struct StoredProfile {
  uint8_t n;
  n1050::Step steps[n1050::MAX_STEPS];
};

class N1050Profile : public Component {
 public:
  void set_controller(modbus_controller::ModbusController *c) { ctrl_ = c; }
  void set_pv(sensor::Sensor *s) { pv_ = s; }
  void set_sp(sensor::Sensor *s) { sp_ = s; }
  void set_status2(sensor::Sensor *s) { status2_ = s; }
  void set_status3(sensor::Sensor *s) { status3_ = s; }
  void set_hard_max(float v) { cfg_.hard_max_c = v; }
  void set_min_sp(float v) { cfg_.min_sp_c = v; }
  void set_tolerance(float c, int window_s) { cfg_.tolerance_c = c; cfg_.tol_window_s = window_s; }
  void set_margin(int s) { cfg_.margin_s = s; }
  void set_deadman(int s) { cfg_.deadman_s = s; }
  void set_alarm(float t, float hyst) { alarm_c_ = t; alarm_hyst_ = hyst; }
  void set_lbdt(int m) { lbdt_ = m; }
  void set_rearm_method(int m) { rearm_ = m; }
  void set_input(int type, int filter_s) { tc_type_ = type; filter_ = filter_s; }
  void set_pid(float pb, float ir, int dt, float ct, float hyst) { pb_ = pb; ir_ = ir; dt_ = dt; ct_ = ct; hyst_ = hyst; }

  void setup() override;
  void loop() override;
  float get_setup_priority() const override { return setup_priority::LATE; }
  void dump_config() override;

  // API actions
  void load_profile(const std::vector<float> &targets, const std::vector<int32_t> &ramp_s,
                    const std::vector<int32_t> &hold_s);
  void start();
  void abort();
  void clear_fault();
#ifdef USE_N1050_DEBUG
  // Debug access to any register. Bypasses the engine and all gates. The result shows in debug_reply().
  void debug_read(int reg, int count);
  void debug_write(int reg, int value);
  std::string debug_reply() const { return debug_reply_; }
#endif

  // Entity getters (YAML template entities poll these)
  std::string state_text() const { return n1050::state_name(engine_->state()); }
  std::string phase_text() const;
  int step_index() const { return engine_->state() == n1050::State::RUNNING ? engine_->step_index() + 1 : 0; }
  int elapsed_s() const { return engine_->elapsed_s(); }
  int remaining_s() const { return engine_->remaining_s(); }
  int deadman_s() const { return engine_->deadman_expiry_s(millis()); }
  std::string fault_text() const { return engine_->fault_reason(); }
  std::string profile_text() const;      // "t:r:h;..." (deg C, seconds)
  std::string last_error() const { return load_error_; }

 protected:
  void write_reg_(uint16_t reg, int16_t value);
  void exec_(const std::vector<n1050::Action> &acts);
  void begin_preflight_();
  std::vector<RegOp> settings_() const;
  void write_verified_(const RegOp &o);
  void verify_(const RegOp &o);
  void cancel_preflight_();
  void finish_preflight_(bool ok, const std::string &why);
  n1050::Observation observe_() const;
  void save_();

  modbus_controller::ModbusController *ctrl_{nullptr};
  sensor::Sensor *pv_{nullptr}, *sp_{nullptr}, *status2_{nullptr}, *status3_{nullptr};
  n1050::EngineConfig cfg_;
  n1050::Engine *engine_{nullptr};
  float alarm_c_{0}, alarm_hyst_{5};
  int lbdt_{0}, rearm_{0};
  uint32_t last_good_read_ms_{0};
  uint32_t last_tick_ms_{0};
  ESPPreferenceObject pref_;
  std::string load_error_;
#ifdef USE_N1050_DEBUG
  std::string debug_reply_;
  uint32_t debug_seq_{0};
#endif

  // preflight job
  uint32_t job_id_{0};
  bool job_active_{false};
  uint32_t job_deadline_ms_{0};
  int job_pending_{0};
  bool job_failed_{false};
  int job_phase_{0};
  int tc_type_{1}, filter_{5}, dt_{0};
  float pb_{0}, ir_{0}, ct_{2}, hyst_{0};
  std::string job_why_;
};

}  // namespace esphome::n1050_profile
