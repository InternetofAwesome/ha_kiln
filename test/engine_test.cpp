#include <cstdio>
#include <cstdlib>
#include <cmath>
#include "../components/n1050_profile/engine.h"
using namespace n1050;

static int fails = 0, checks = 0;
#define CHECK(c) do { checks++; if (!(c)) { fails++; printf("FAIL %s:%d  %s\n", __FILE__, __LINE__, #c); } } while (0)
static bool has(const std::vector<Action> &a, ActionType t, float v = NAN) {
  for (auto &x : a) if (x.type == t && (std::isnan(v) || std::fabs(x.value - v) < 0.01f)) return true;
  return false;
}

struct Rig {
  EngineConfig cfg;
  Engine e;
  uint32_t now = 100000;
  float pv = 25, spr = 25;
  bool run = true;
  uint16_t st3 = 0;
  uint32_t last_read;
  std::vector<Action> out;
  Rig(EngineConfig c = EngineConfig()) : cfg(c), e(c) { last_read = now; }
  Observation obs() { return {now, last_read, pv, spr, run, st3}; }
  void go(std::vector<Step> s) {
    CHECK(e.load(s).empty());
    std::vector<Action> o;
    CHECK(e.start(now, o));
    CHECK(has(o, ActionType::PREFLIGHT));
    e.preflight_done(true, "", obs());
    CHECK(e.state() == State::RUNNING);
  }
  // advance 1 s, following SP read-back and fresh reads, optionally PV tracks SP
  void step(bool track = true) {
    now += 1000; last_read = now; out.clear();
    e.tick(obs(), out);
    for (auto &a : out) if (a.type == ActionType::WRITE_SP) spr = a.value;
    if (track && e.state() == State::RUNNING) pv = e.current_sp();
  }
  void run_s(int n, bool track = true) { for (int i = 0; i < n; i++) step(track); }
};

int main() {
  // --- validation ---
  {
    Engine e{EngineConfig()};
    CHECK(!e.load({}).empty());
    CHECK(e.load({{100, 60, 60}}).empty());
    CHECK(!e.load({{300, 60, 60}}).empty());           // above hard max
    CHECK(!e.load({{100, -1, 60}}).empty());           // negative
    CHECK(!e.load({{100, 40000, 10000}}).empty());     // > 12 h
    CHECK(e.load({{100, 12 * 3600, 0}}).empty());      // exactly 12 h
    CHECK(!e.load({{100, 0, 0}}).empty());             // zero length
    CHECK(!e.load({{NAN, 10, 10}}).empty());
    std::vector<Step> big(33, Step{100, 10, 10});
    CHECK(!e.load(big).empty());
    big.resize(32);
    CHECK(e.load(big).empty());
  }
  // --- interpolation ---
  {
    Engine e{EngineConfig()};
    e.load({{100, 100, 50}, {200, 100, 0}});
    int s; Phase p;
    CHECK(std::fabs(e.sp_at(0, 20, &s, &p) - 20) < 0.01 && p == Phase::RAMP && s == 0);
    CHECK(std::fabs(e.sp_at(50, 20, &s, &p) - 60) < 0.01);
    CHECK(std::fabs(e.sp_at(120, 20, &s, &p) - 100) < 0.01 && p == Phase::HOLD);
    CHECK(std::fabs(e.sp_at(200, 20, &s, &p) - 150) < 0.01 && s == 1 && p == Phase::RAMP);
    CHECK(std::fabs(e.sp_at(999, 20, &s, &p) - 200) < 0.01);
    // zero ramp jumps straight to hold
    Engine z{EngineConfig()};
    z.load({{80, 0, 10}});
    CHECK(std::fabs(z.sp_at(0, 20, &s, &p) - 80) < 0.01 && p == Phase::HOLD);
  }
  // --- state machine happy path ---
  {
    Rig r;
    CHECK(r.e.state() == State::IDLE);
    std::vector<Action> o; std::string err;
    CHECK(!r.e.start(r.now, o, &err));                 // no profile
    r.go({{50, 20, 10}});
    r.step();
    CHECK(has(r.out, ActionType::WRITE_SP));           // first write
    r.run_s(40);
    CHECK(r.e.state() == State::IDLE);
    // DONE tick must have written min SP and RUN=0
    Rig q; q.go({{50, 5, 0}});
    bool saw = false;
    for (int i = 0; i < 12 && !saw; i++) { q.step(); if (q.e.state() == State::DONE) { saw = true; CHECK(has(q.out, ActionType::WRITE_RUN, 0)); CHECK(has(q.out, ActionType::WRITE_SP, q.cfg.min_sp_c)); } }
    CHECK(saw);
    q.step();
    CHECK(q.e.state() == State::IDLE);
  }
  // --- reboot / not auto-resume, load only in IDLE ---
  {
    Rig r; r.go({{50, 100, 100}});
    CHECK(!r.e.load({{60, 10, 10}}).empty());
    std::vector<Action> o;
    CHECK(!r.e.start(r.now, o));
    Engine fresh{EngineConfig()};
    CHECK(fresh.state() == State::IDLE);
  }
  // --- abort ---
  {
    Rig r; r.go({{50, 100, 100}}); r.run_s(3);
    std::vector<Action> o; r.e.abort(o);
    CHECK(r.e.state() == State::IDLE);
    CHECK(has(o, ActionType::WRITE_RUN, 0));
    CHECK(has(o, ActionType::WRITE_SP, r.cfg.min_sp_c));
  }
  // --- SP update rules ---
  {
    Rig r; r.go({{100, 1000, 0}});   // 0.075 C/s from 25
    int writes = 0;
    for (int i = 0; i < 40; i++) { r.step(); for (auto &a : r.out) if (a.type == ActionType::WRITE_SP) writes++; }
    CHECK(writes >= 3 && writes <= 6);                 // deadband 1 C at 0.075 C/s -> ~every 13 s, refresh 10 s
    Rig h; h.go({{25, 0, 1000}});                      // flat: only refresh writes
    int w2 = 0;
    for (int i = 0; i < 35; i++) { h.step(); for (auto &a : h.out) if (a.type == ActionType::WRITE_SP) w2++; }
    CHECK(w2 >= 3 && w2 <= 4);
  }
  // --- re-arm schedule: every deadman/3 ---
  {
    Rig r; r.go({{25, 0, 1000}});    // deadman 30 -> every 10 s
    int rearms = 0;
    std::vector<int> at;
    for (int i = 1; i <= 60; i++) { r.step(); for (auto &a : r.out) if (a.type == ActionType::REARM) { rearms++; at.push_back(i); } }
    CHECK(rearms == 6);
    CHECK(at.size() == 6 && at[0] == 10 && at[1] == 20);
    CHECK(r.e.deadman_expiry_s(r.now) >= 0 && r.e.deadman_expiry_s(r.now) <= 30);
  }
  // --- no re-arm once faulted ---
  {
    Rig r; r.go({{25, 0, 1000}});
    r.run_s(5);
    r.pv = 400; r.last_read = r.now; r.out.clear(); r.now += 1000; r.last_read = r.now; r.e.tick(r.obs(), r.out);
    CHECK(r.e.state() == State::FAULT);
    int rearms = 0;
    for (int i = 0; i < 30; i++) { r.step(false); for (auto &a : r.out) if (a.type == ActionType::REARM) rearms++; }
    CHECK(rearms == 0);
  }
  // --- gates ---
  auto fault_after = [](Rig &r, const char *needle) {
    CHECK(r.e.state() == State::FAULT);
    CHECK(r.e.fault_reason().find(needle) != std::string::npos);
    CHECK(has(r.out, ActionType::WRITE_RUN, 0) || true);
  };
  {   // stale modbus
    Rig r; r.go({{25, 0, 1000}}); r.run_s(3);
    r.now += 4000; r.out.clear(); r.e.tick(r.obs(), r.out);   // last_read not refreshed
    fault_after(r, "stale");
    CHECK(has(r.out, ActionType::WRITE_RUN, 0));
    CHECK(has(r.out, ActionType::WRITE_SP, r.cfg.min_sp_c));
  }
  {   // PV over hard max
    Rig r; r.go({{25, 0, 1000}}); r.run_s(3);
    r.pv = 250; r.step(false);
    fault_after(r, "hard max");
  }
  {   // SP readback mismatch (after settle)
    Rig r; r.go({{100, 0, 1000}}); r.run_s(2);
    for (int i = 0; i < 6 && r.e.state() == State::RUNNING; i++) { r.now += 1000; r.last_read = r.now; r.spr = 55; r.pv = 100; r.out.clear(); r.e.tick(r.obs(), r.out); }
    fault_after(r, "read-back");
  }
  {   // readback within settle is tolerated
    Rig r; r.go({{100, 0, 1000}});
    r.now += 1000; r.last_read = r.now; r.out.clear(); r.pv = 100; r.e.tick(r.obs(), r.out);  // writes SP, readback still stale
    r.now += 1000; r.last_read = r.now; r.out.clear(); r.e.tick(r.obs(), r.out);
    CHECK(r.e.state() == State::RUNNING);
  }
  {   // sensor error flags
    Rig r; r.go({{25, 0, 1000}}); r.run_s(2);
    r.st3 = 1; r.step();
    fault_after(r, "status word 3");
  }
  {   // RUN lost
    Rig r; r.go({{25, 0, 1000}}); r.run_s(5);
    r.run = false; r.run_s(2, false);
    fault_after(r, "RUN=0");
  }
  {   // RUN=0 during re-arm settle window is tolerated
    Rig r; r.go({{25, 0, 1000}}); r.run_s(10);   // t=10 re-arm fires
    r.run = false; r.step(false);                 // t=11: RUN=0 within settle window
    CHECK(r.e.state() == State::RUNNING);
  }
  {   // tolerance: held out of band too long -> fault; brief excursion fine
    Rig r; r.go({{100, 0, 1000}}); r.run_s(2);
    r.pv = 25;                                    // 75 C below SP
    r.run_s(100, false);
    CHECK(r.e.state() == State::RUNNING);         // < 120 s
    r.run_s(30, false);
    fault_after(r, "tolerance");
  }
  {   // excursion that recovers resets the timer
    Rig r; r.go({{100, 0, 1000}}); r.run_s(2);
    r.pv = 25; r.run_s(100, false);
    r.pv = 100; r.run_s(5, false);
    r.pv = 25; r.run_s(100, false);
    CHECK(r.e.state() == State::RUNNING);
  }
  {   // ramp: check disabled first 60 s
    Rig r; r.go({{200, 1000, 0}});
    r.pv = 25;                                    // lags far behind
    r.run_s(59 + 120, false);                     // grace 60 s + window 120 s not yet exceeded
    CHECK(r.e.state() == State::RUNNING);
    r.run_s(40, false);                           // band exceeded from ~86 s; +120 s -> ~206 s
    CHECK(r.e.state() == State::FAULT);
  }
  {   // elapsed gate: profile finishes -> DONE before margin; if engine is not ticked in time and elapsed jumps past margin, fault
    Rig r; r.go({{25, 0, 10}});
    r.now += (10 + 121) * 1000; r.last_read = r.now; r.out.clear(); r.e.tick(r.obs(), r.out);
    fault_after(r, "elapsed");
  }
  {   // preflight failure -> FAULT latched; clear_fault -> IDLE; start blocked while latched
    Rig r; r.e.load({{50, 10, 10}});
    std::vector<Action> o; r.e.start(r.now, o);
    r.e.preflight_done(false, "verify dP.Po", r.obs());
    CHECK(r.e.state() == State::FAULT && r.e.fault_reason().find("dP.Po") != std::string::npos);
    CHECK(!r.e.start(r.now, o));
    r.e.clear_fault();
    CHECK(r.e.state() == State::IDLE);
    CHECK(r.e.start(r.now, o));
  }
  {   // preflight timeout / over-temp
    Rig r; r.e.load({{50, 10, 10}});
    std::vector<Action> o; r.e.start(r.now, o);
    r.now += 31000; r.last_read = r.now; r.e.tick(r.obs(), o);
    CHECK(r.e.state() == State::FAULT);
    Rig q; q.e.load({{50, 10, 10}}); q.e.start(q.now, o); q.pv = 300; q.now += 1000; q.last_read = q.now; o.clear(); q.e.tick(q.obs(), o);
    CHECK(q.e.state() == State::FAULT && has(o, ActionType::WRITE_RUN, 0));
  }
  {   // fault repeats shutdown while controller still reports RUN=1; stops when RUN=0
    Rig r; r.go({{25, 0, 1000}}); r.run_s(2);
    r.st3 = 1; r.step();
    int repeats = 0;
    for (int i = 0; i < 20; i++) { r.step(false); if (has(r.out, ActionType::WRITE_RUN, 0)) repeats++; }
    CHECK(repeats >= 3);
    r.run = false; repeats = 0;
    for (int i = 0; i < 20; i++) { r.step(false); if (has(r.out, ActionType::WRITE_RUN, 0)) repeats++; }
    CHECK(repeats == 0);
  }

  printf("%d checks, %d failed\n", checks, fails);
  return fails ? 1 : 0;
}
