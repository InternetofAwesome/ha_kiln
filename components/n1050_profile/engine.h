// Pure C++ profile engine for the N1050 controller. No ESPHome includes.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

namespace n1050 {

constexpr int MAX_STEPS = 32;
constexpr int MAX_TOTAL_S = 12 * 3600;

struct Step {
  float target_c;
  int ramp_s;
  int hold_s;
};

struct EngineConfig {
  float hard_max_c = 250.0f;
  float min_sp_c = 20.0f;         // safe setpoint written on done/abort/fault
  float tolerance_c = 15.0f;      // |PV-SP| band
  int tol_window_s = 120;         // max time outside the band
  int ramp_grace_s = 60;          // band check starts this long into a ramp
  int margin_s = 120;             // elapsed < length + margin
  int deadman_s = 30;             // T1 value; re-arm every deadman_s/3
  uint32_t comm_max_ms = 3000;    // last good read max age
  uint32_t sp_settle_ms = 3000;   // grace after an SP write before read-back is compared
  uint32_t run_settle_ms = 3000;  // grace after RUN write / re-arm before RUN=1 is required
  float sp_deadband_c = 1.0f;     // write SP when moved by this much
  uint32_t sp_refresh_ms = 10000; // or at least this often
  float sp_readback_tol_c = 0.5f;
  uint32_t preflight_timeout_ms = 30000;
  uint32_t fault_repeat_ms = 5000;  // repeat shutdown writes while latched
};

enum class State { IDLE, PREFLIGHT, RUNNING, DONE, FAULT };
enum class Phase { NONE, RAMP, HOLD };
enum class ActionType { WRITE_SP, WRITE_RUN, REARM, PREFLIGHT };

struct Action {
  ActionType type;
  float value;  // SP in C for WRITE_SP, 0/1 for WRITE_RUN
};

struct Observation {
  uint32_t now_ms;
  uint32_t last_good_read_ms;
  float pv_c;
  float sp_readback_c;
  bool run_flag;       // status word 2 bit 1
  uint16_t status3;    // sensor error flags
};

const char *state_name(State s);

class Engine {
 public:
  explicit Engine(const EngineConfig &cfg) : cfg_(cfg) {}

  // Returns "" on success, else the rejection reason. Rejects while not IDLE.
  std::string load(const std::vector<Step> &steps);
  const std::vector<Step> &steps() const { return steps_; }

  bool start(uint32_t now_ms, std::vector<Action> &out, std::string *err = nullptr);
  // Glue reports the outcome of the deadman config write/verify + RUN=1.
  void preflight_done(bool ok, const std::string &reason, const Observation &o);
  void abort(std::vector<Action> &out);
  void clear_fault();
  // Call about once per second. Appends actions to `out`.
  void tick(const Observation &o, std::vector<Action> &out);

  State state() const { return state_; }
  Phase phase() const { return phase_; }
  int step_index() const { return step_; }
  int elapsed_s() const { return elapsed_s_; }
  int remaining_s() const;
  int total_s() const { return total_s_; }
  const std::string &fault_reason() const { return fault_; }
  float current_sp() const { return sp_; }
  int deadman_expiry_s(uint32_t now_ms) const;  // seconds until T1 would expire, -1 if not armed

  // Pure helpers (tested directly).
  static int total_seconds(const std::vector<Step> &s);
  // SP at elapsed time t, start_c = ramp origin. Fills step/phase.
  float sp_at(float t_s, float start_c, int *step, Phase *phase) const;

 private:
  void fault(const std::string &why, std::vector<Action> &out);
  void shutdown_actions(std::vector<Action> &out);

  EngineConfig cfg_;
  std::vector<Step> steps_;
  State state_ = State::IDLE;
  Phase phase_ = Phase::NONE;
  int step_ = -1;
  int total_s_ = 0;
  int elapsed_s_ = 0;
  float start_c_ = 0;
  float sp_ = 0;
  std::string fault_;

  uint32_t t_start_ms_ = 0;      // RUNNING start (or PREFLIGHT start before that)
  uint32_t last_sp_write_ms_ = 0;
  float last_sp_written_ = 0;
  bool sp_written_ = false;
  uint32_t last_rearm_ms_ = 0;
  uint32_t last_run_write_ms_ = 0;
  uint32_t last_fault_out_ms_ = 0;
  bool out_of_tol_ = false;
  uint32_t out_of_tol_since_ms_ = 0;
};

}  // namespace n1050
