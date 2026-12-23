# ha_kiln

Temperature/ramp/hold profiles for a Novus N1050 PID controller, run by an ESP32-S2 (ESPHome) from Home Assistant.
The N1050 does the PID; the ESP sequences the profile and keeps re-arming the N1050's T1 timer, so heat stops if the ESP does.

**This controls a heater. It has had bench testing only. Read the setup doc, set your own limits, and use at your own risk.**

- [docs/n1050_setup.md](docs/n1050_setup.md): wiring, controller setup, flashing, bench tests. The N1050 manual is available from Novus.
- `kiln.yaml`, `components/`: ESPHome node. Copy `secrets.yaml.example` to `secrets.yaml`.
- `debug.yaml`, `tools/n1050.py`: raw register access that **bypasses every safety gate**; included by `kiln.yaml`, delete the `packages:` line to compile it out.
- Dashboard card: in HACS add this repository as a custom repository of type Dashboard.
