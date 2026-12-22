# N1050 oven controller: setup, install, bench tests

## Wiring (verify against the HiLetgo board and manual before powering)
| ESP32-S2 Mini | HiLetgo TTL-RS485 |
|---|---|
| GPIO38 (TX) | RX |
| GPIO39 (RX) | TX |
| 3V3 / GND | VCC / GND |

RS485: N1050 terminal 15 (D1) -> B(+), 16 (D0) -> A(-), 17 (GND) -> module GND. If there is no response, swap A/B first.
The board has automatic flow control (no DE/RE pin). Jumper R0 shorted = 120 ohm termination (fine on the bench).
SSR drive line: OUT1 -> SSR through OUT4's NC contact (Hi alarm opens it, independent of the ESP).

## N1050 panel config (set once, by hand or NConfig)
Type = your thermocouple (K for a kiln), unit = C, Addr = 1, bAud = 9600, Prty = none, Act = re, out1 = Ctrl,
Ct = 2 s (SSR), run PID autotune. The ESP writes and verifies the rest at every start (see `n1050_profile.cpp`
`begin_preflight_`): dP.Po 2, SP.HL = hard max, out4 = A1, Fu.A1 = Hi, SP.A1, HY.A1, LBDT, t.tb = MM:SS, t1 = deadman,
t2 = 0, t.Str = RUN, t.RUN = off, SP = min.

## Firmware
```
uv venv --python 3.12 ~/esphome-venv && uv pip install --python ~/esphome-venv/bin/python esphome   # once
# create esphome/secrets.yaml (gitignored; the current file holds compile-only placeholders): wifi_ssid, wifi_password, api_key (openssl rand -base64 32), ota_password
~/esphome-venv/bin/esphome compile esphome/n1050-oven.yaml
~/esphome-venv/bin/esphome run esphome/n1050-oven.yaml        # first flash over USB
```
Edit the safety substitutions at the top of `n1050-oven.yaml` (hard_max 750, alarm_temp 780 are placeholders; alarm_temp must be >= hard_max).
The PV gate faults at PV >= hard_max, so keep targets below it or expect a fault on overshoot.
Host tests: `g++ -std=c++17 -o /tmp/t esphome/test/engine_test.cpp esphome/components/n1050_profile/engine.cpp && /tmp/t`
and `bun esphome/test/card_test.mjs`.

## Home Assistant card
1. Copy `esphome/ha/n1050-profile-card.js` to `<config>/www/` and add it as a dashboard resource: `/local/n1050-profile-card.js`, type module.
2. Card YAML:
```
type: custom:n1050-profile-card
node: n1050_oven       # ESPHome node name, '-' as '_': services are esphome.n1050_oven_start etc.
hard_max: 750          # keep equal to the firmware
min_sp: 20
```
3. Entity ids are assumed `sensor.<node>_pv`, `_sp`, `_mv`, `_profile_state`, `_profile_phase`, `_fault_reason`, `_last_error`, `_profile`,
`_step`, `_elapsed`, `_remaining`, `_deadman_expiry`. If HA names them differently, override with `entities: {pv: sensor.xyz, ...}`.
4. Start and Abort ask for confirmation in the card only; HA scripts calling the services bypass it.
5. Plan comes from `sensor.<node>_profile` (compact `target:ramp_s:hold_s;...`, seconds) or, if over 250 chars, from the event `esphome.<node>_profile`.

## Bench tests (user, before first real heat; no heater load)
Read-only first: flash, confirm PV/SP/MV/status words update, swap A/B if not. Then:
- [ ] 1. Re-arm: try `rearm: run_toggle` and `t1_write`; pick the one that restarts T1 with no output glitch; check whether run_toggle resets the PID (watch MV).
- [ ] 2. T1 expiry -> RUN = 0 and outputs off, seen in status word 2.
- [ ] 3. Power-cycle the N1050 mid-run: what RUN and T1 do on power-up.
- [ ] 4. SP scaling: writing 2000 to reg 0 should show 200.0 C (VALUE_SCALE in n1050_profile.h); do SP writes persist across a power cycle (EEPROM wear)?
- [ ] 5. Hi alarm opens the SSR line with the ESP unplugged.
- [ ] 6. Failure drills: pull ESP power, kill Wi-Fi, unplug RS485, hang the loop (debug action) -> off within T1 each time.
- [ ] 7. Preflight read-back: confirm every config register passes (log), and that a deliberately wrong value (e.g. alarm_temp above the N1050 limit) faults instead of starting.
- [ ] 8. F-key re-arm (deferred): not implemented; revisit only if neither run_toggle nor t1_write works.
