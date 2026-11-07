#include "engine.h"

#include <algorithm>
#include <cmath>

namespace n1050 {

const char *state_name(State s) {
  switch (s) {
    case State::IDLE: return "IDLE";
    case State::PREFLIGHT: return "PREFLIGHT";
    case State::RUNNING: return "RUNNING";
    case State::DONE: return "DONE";
    case State::FAULT: return "FAULT";
  }
  return "?";
}

int Engine::total_seconds(const std::vector<Step> &s) {
  long t = 0;
  for (auto &x : s) t += (long) x.ramp_s + x.hold_s;
  return t > 1000000 ? 1000000 : (int) t;
}

std::string Engine::load(const std::vector<Step> &steps) {
  if (state_ != State::IDLE) return "profile can only be loaded while IDLE";
  if (steps.empty()) return "empty profile";
  if ((int) steps.size() > MAX_STEPS) return "more than 32 steps";
  for (size_t i = 0; i < steps.size(); i++) {
    const Step &s = steps[i];
    if (!std::isfinite(s.target_c)) return "step " + std::to_string(i + 1) + ": target not a number";
    if (s.target_c > cfg_.hard_max_c) return "step " + std::to_string(i + 1) + ": target above hard max";
    if (s.target_c < cfg_.min_sp_c) return "step " + std::to_string(i + 1) + ": target below minimum";
    if (s.ramp_s < 0 || s.hold_s < 0) return "step " + std::to_string(i + 1) + ": negative time";
  }
  if (total_seconds(steps) > MAX_TOTAL_S) return "profile longer than 12 h";
  if (total_seconds(steps) <= 0) return "profile has zero length";
  steps_ = steps;
  total_s_ = total_seconds(steps_);
  return "";
}

float Engine::sp_at(float t, float start_c, int *step, Phase *phase) const {
  float from = start_c;
  float t0 = 0;
  for (size_t i = 0; i < steps_.size(); i++) {
    const Step &s = steps_[i];
    if (t < t0 + s.ramp_s) {
      if (step) *step = (int) i;
      if (phase) *phase = Phase::RAMP;
      return from + (s.target_c - from) * ((t - t0) / (float) s.ramp_s);
    }
    t0 += s.ramp_s;
    if (t < t0 + s.hold_s) {
      if (step) *step = (int) i;
      if (phase) *phase = Phase::HOLD;
      return s.target_c;
    }
    t0 += s.hold_s;
    from = s.target_c;
  }
  if (step) *step = (int) steps_.size() - 1;
  if (phase) *phase = Phase::HOLD;
  return steps_.empty() ? start_c : steps_.back().target_c;
}

bool Engine::start(uint32_t now_ms, std::vector<Action> &out, std::string *err) {
  std::string why;
  if (state_ == State::FAULT) why = "fault latched; clear it first";
  else if (state_ != State::IDLE) why = "not IDLE";
  else if (steps_.empty()) why = "no profile loaded";
  if (!why.empty()) {
    if (err) *err = why;
    return false;
  }
  state_ = State::PREFLIGHT;
  t_start_ms_ = now_ms;
  fault_.clear();
  out.push_back({ActionType::PREFLIGHT, 0});
  return true;
}

void Engine::preflight_done(bool ok, const std::string &reason, const Observation &o) {
  if (state_ != State::PREFLIGHT) return;
  if (!ok) {
    state_ = State::FAULT;
    fault_ = "preflight: " + reason;
    last_fault_out_ms_ = 0;
    return;
  }
  state_ = State::RUNNING;
  t_start_ms_ = o.now_ms;
  start_c_ = o.pv_c;
  elapsed_s_ = 0;
  sp_written_ = false;
  last_rearm_ms_ = o.now_ms;   // RUN=1 with t.Str=RUN started T1 now
  last_run_write_ms_ = o.now_ms;
  out_of_tol_ = false;
  phase_ = Phase::RAMP;
  step_ = 0;
}

void Engine::shutdown_actions(std::vector<Action> &out) {
  out.push_back({ActionType::WRITE_SP, cfg_.min_sp_c});
  out.push_back({ActionType::WRITE_RUN, 0});
}

void Engine::fault(const std::string &why, std::vector<Action> &out) {
  if (state_ == State::FAULT) return;
  state_ = State::FAULT;
  fault_ = why;
  phase_ = Phase::NONE;
  shutdown_actions(out);
  last_fault_out_ms_ = 0;  // set by tick on next pass; first output already emitted
  sp_written_ = false;
}

void Engine::abort(std::vector<Action> &out) {
  if (state_ == State::FAULT || state_ == State::IDLE) return;
  state_ = State::IDLE;
  phase_ = Phase::NONE;
  step_ = -1;
  sp_written_ = false;
  shutdown_actions(out);
}

void Engine::clear_fault() {
  if (state_ != State::FAULT) return;
  state_ = State::IDLE;
  fault_.clear();
  phase_ = Phase::NONE;
  step_ = -1;
}

int Engine::remaining_s() const {
  if (state_ != State::RUNNING) return 0;
  return std::max(0, total_s_ - elapsed_s_);
}

int Engine::deadman_expiry_s(uint32_t now_ms) const {
  if (state_ != State::RUNNING) return -1;
  int e = cfg_.deadman_s - (int) ((now_ms - last_rearm_ms_) / 1000);
  return e < 0 ? 0 : e;
}

void Engine::tick(const Observation &o, std::vector<Action> &out) {
  switch (state_) {
    case State::IDLE:
      return;
    case State::DONE:
      state_ = State::IDLE;
      phase_ = Phase::NONE;
      step_ = -1;
      return;
    case State::FAULT:
      // keep pushing the safe state until the controller confirms RUN=0
      if (o.run_flag && (last_fault_out_ms_ == 0 || o.now_ms - last_fault_out_ms_ >= cfg_.fault_repeat_ms)) {
        shutdown_actions(out);
        last_fault_out_ms_ = o.now_ms ? o.now_ms : 1;
      } else if (last_fault_out_ms_ == 0) {
        last_fault_out_ms_ = o.now_ms ? o.now_ms : 1;
      }
      return;
    case State::PREFLIGHT:
      if (o.now_ms - o.last_good_read_ms > cfg_.comm_max_ms && o.now_ms - t_start_ms_ > cfg_.comm_max_ms) {
        fault("modbus read stale", out);
      } else if (o.pv_c >= cfg_.hard_max_c) {
        fault("PV at or above hard max", out);
      } else if (o.now_ms - t_start_ms_ > cfg_.preflight_timeout_ms) {
        fault("preflight timeout", out);
      }
      return;
    case State::RUNNING:
      break;
  }

  // ---- RUNNING gates ----
  elapsed_s_ = (int) ((o.now_ms - t_start_ms_) / 1000);
  if (o.now_ms - o.last_good_read_ms > cfg_.comm_max_ms) return fault("modbus read stale", out);
  if (!(o.pv_c < cfg_.hard_max_c)) return fault("PV at or above hard max", out);
  if (o.status3 != 0) return fault("sensor error flags (status word 3)", out);
  if (elapsed_s_ >= total_s_ + cfg_.margin_s) return fault("elapsed exceeded profile length", out);
  if (!o.run_flag && o.now_ms - last_run_write_ms_ > cfg_.run_settle_ms)
    return fault("N1050 reports RUN=0 unexpectedly", out);
  if (sp_written_ && o.now_ms - last_sp_write_ms_ > cfg_.sp_settle_ms &&
      std::fabs(o.sp_readback_c - last_sp_written_) > cfg_.sp_readback_tol_c)
    return fault("SP read-back mismatch", out);

  // ---- profile position ----
  if (elapsed_s_ >= total_s_) {
    state_ = State::DONE;
    phase_ = Phase::NONE;
    sp_ = cfg_.min_sp_c;
    shutdown_actions(out);
    return;
  }
  sp_ = sp_at((float) (o.now_ms - t_start_ms_) / 1000.0f, start_c_, &step_, &phase_);

  // ---- tolerance gate ----
  float step_t0 = 0;
  for (int i = 0; i < step_; i++) step_t0 += steps_[i].ramp_s + steps_[i].hold_s;
  bool check = (phase_ == Phase::HOLD) || (phase_ == Phase::RAMP && (elapsed_s_ - step_t0) >= cfg_.ramp_grace_s);
  if (check && std::fabs(o.pv_c - sp_) > cfg_.tolerance_c) {
    if (!out_of_tol_) {
      out_of_tol_ = true;
      out_of_tol_since_ms_ = o.now_ms;
    } else if (o.now_ms - out_of_tol_since_ms_ > (uint32_t) cfg_.tol_window_s * 1000u) {
      return fault("PV outside tolerance too long", out);
    }
  } else {
    out_of_tol_ = false;
  }

  // ---- SP write ----
  if (!sp_written_ || std::fabs(sp_ - last_sp_written_) >= cfg_.sp_deadband_c ||
      o.now_ms - last_sp_write_ms_ >= cfg_.sp_refresh_ms) {
    out.push_back({ActionType::WRITE_SP, sp_});
    last_sp_written_ = sp_;
    last_sp_write_ms_ = o.now_ms;
    sp_written_ = true;
  }

  // ---- deadman feed (all gates passed above) ----
  uint32_t period = (uint32_t) cfg_.deadman_s * 1000u / 3u;
  if (o.now_ms - last_rearm_ms_ >= period) {
    out.push_back({ActionType::REARM, 0});
    last_rearm_ms_ = o.now_ms;
    last_run_write_ms_ = o.now_ms;
  }
}

}  // namespace n1050
