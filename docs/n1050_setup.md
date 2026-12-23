# N1050 oven controller: setup, install, bench tests

## Wiring (verify against the HiLetgo board and manual before powering)
| ESP32-S2 Mini | HiLetgo TTL-RS485 |
|---|---|
| GPIO37 (TX) | TXD |
| GPIO39 (RX) | RXD |
| 3V3 / GND | VCC / GND |

RS485: N1050 terminal 15 (D1) -> B(+), 16 (D0) -> A(-), 17 (GND) -> module GND. If there is no response, swap A/B first.
The board has automatic flow control (no DE/RE pin). Jumper R0 shorted = 120 ohm termination (fine on the bench).
SSR drive line: OUT1 -> SSR through OUT4's NC contact (Hi alarm opens it, independent of the ESP).

## N1050 panel config (set once, by hand or NConfig)
Type = your thermocouple (K for a kiln), unit = C, Addr = 1, bAud = 115.2, Prty = none, Act = re, out1 = Ctrl,
Ct = 2 s (SSR), run PID autotune. The ESP writes and verifies the rest at every start (see `n1050_profile.cpp`
`begin_preflight_`): dP.Po 2, SP.HL = hard max, out4 = A1, Fu.A1 = Hi, SP.A1, HY.A1, LBDT, t.tb = MM:SS, t1 = deadman,
t2 = 0, t.Str = RUN, t.RUN = off, SP = min.

## Firmware
```
uv venv --python 3.12 ~/esphome-venv && uv pip install --python ~/esphome-venv/bin/python esphome   # once
cp -n secrets.yaml.example secrets.yaml   # gitignored; fill in wifi, encryption_key_kiln, ota_password
~/esphome-venv/bin/esphome compile kiln.yaml
~/esphome-venv/bin/esphome run kiln.yaml        # first flash over USB
```
Edit the safety substitutions at the top of `kiln.yaml` (hard_max 750, alarm_temp 750 are placeholders; keep alarm_temp = hard_max).
The PV gate faults at PV >= hard_max, so keep targets below it or expect a fault on overshoot.
Host tests: `g++ -std=c++17 -o /tmp/t test/engine_test.cpp components/n1050_profile/engine.cpp && /tmp/t`
and `bun test/card_test.mjs`.

## Home Assistant card
1. Install with HACS (custom repository, type Dashboard), which adds the resource. By hand: copy `dist/n1050-profile-card.js` to `<config>/www/` and add `/local/n1050-profile-card.js` as a JavaScript module resource.
2. Card YAML:
```
type: custom:n1050-profile-card
node: kiln       # ESPHome node name, '-' as '_': services are esphome.kiln_start etc.
entity_prefix: garage_kiln   # HA prefixes the area: sensor.garage_kiln_pv etc.
hard_max: 750          # keep equal to the firmware
min_sp: 20
recent_minutes: 30   # window of the lower graph
pb_span: 1520        # input span in deg C for the P and D estimates (type K)
```
3. Entity ids are assumed `sensor.<entity_prefix, default node>_pv`, `_sp`, `_mv`, `_profile_state`, `_profile_phase`, `_fault_reason`, `_last_error`, `_profile`,
`_step`, `_elapsed`, `_remaining`, `_deadman_expiry`, `_pid_pb`, `_pid_ir`, `_pid_dt`. If HA names them differently, override with `entities: {pv: sensor.xyz, ...}`.
   Tap the card for the full-screen editor and controls. P, I and D on the lower graph are estimates (the N1050 reports only
   its total output): P and D from SP, PV, Pb and Dt; I = output - P - D, omitted while the output is at 0 or 100 %.
4. Start and Abort ask for confirmation in the card only; HA scripts calling the services bypass it.
5. Plan comes from `sensor.<node>_profile` (compact `target:ramp_s:hold_s;...`, seconds) or, if over 250 chars, from the event `esphome.<node>_profile`.

## Bench tests (user, before first real heat; no heater load)
Read-only first: flash, confirm PV/SP/MV/status words update, swap A/B if not. Then:
- [ ] 1. Re-arm: RUN=0, 0.5 s, RUN=1 restarts T1 (found 2026-12-22; t1 write and gapless toggle do not). Still to check: does it reset the PID (watch MV)?
- [x] 2. T1 expiry -> RUN = 0, seen in status word 2 (2026-12-22; output terminals not yet measured).
- [x] 3. Power-cycle (2026-12-22): RUN and SP persist, output resumes at once; T1 restarts at power-up and drops RUN. Open TC at power-up: PV reads full scale, status3 0x000c, no output, Hi alarm on.
- [ ] 4. SP scaling confirmed x10 and SP persists across a power cycle (2026-12-22). Still open: EEPROM wear from frequent SP writes.
- [x] 5. Hi alarm opens the SSR line (2026-12-22, metered at SSR input: 5 V -> 0 V with OUT1 still on). The cut is N1050 + wiring only, no ESP involved.
- [ ] 6. Failure drills: pull ESP power, kill Wi-Fi, unplug RS485, hang the loop (debug action) -> off within T1 each time.
- [ ] 7. Preflight read-back: confirm every config register passes (log), and that a deliberately wrong value (e.g. alarm_temp above the N1050 limit) faults instead of starting.
- [ ] 8. F-key re-arm (deferred): not implemented; revisit only if neither run_toggle nor t1_write works.

## Debug access (no front panel needed)
`tools/n1050.py r ADDR [COUNT] | w ADDR VALUE | a start|abort|clear_fault` (registers: manual, attachment 1).
Writes bypass every safety gate. To compile it out, delete the `packages: debug:` include in `kiln.yaml`.
