#!/usr/bin/env python3
"""Raw N1050 register access through the kiln ESP and Home Assistant. No safety gates.

  n1050.py r ADDR [COUNT]     read COUNT (<=16) registers
  n1050.py w ADDR VALUE       write one register, then read it back
  n1050.py a ACTION           start | abort | clear_fault
Runs on the HA box over ssh; its API token is used there and never leaves it.
"""
import json, subprocess, sys

HOST = "root@homeassistant.lan"
NODES = "kiln,n1050_oven"  # HA kept the pre-rename name for the older actions
REMOTE = r'''
import json, os, sys, time, urllib.request
def api(path, data=None):
    req = urllib.request.Request("http://supervisor/core/api/" + path,
        data=None if data is None else json.dumps(data).encode(),
        headers={"Authorization": "Bearer " + os.environ["SUPERVISOR_TOKEN"], "Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=15))
nodes, action, data = sys.argv[1].split(","), sys.argv[2], json.loads(sys.argv[3])
services = next(d["services"] for d in api("services") if d["domain"] == "esphome")
service = next((f"{n}_{action}" for n in nodes if f"{n}_{action}" in services), None)
if service is None:
    sys.exit("action not in HA (is debug compiled in?): " + action)
def reply():
    for s in api("states"):
        if s["entity_id"].endswith(tuple(n + "_debug_reply" for n in nodes)):
            return s["state"]
    sys.exit("no debug_reply entity")
before = reply() if action.endswith("register") else None
api("services/esphome/" + service, data)
if before is None:
    print("sent")
else:
    for _ in range(20):
        time.sleep(0.3)
        r = reply()
        if r != before and "pending" not in r:
            print(r); break
    else:
        print("no reply (rejected by the N1050, or it is off):", reply())
'''

def main(a):
    if len(a) >= 2 and a[0] == "r":
        action, data = "read_register", {"address": int(a[1]), "count": int(a[2]) if len(a) > 2 else 1}
    elif len(a) == 3 and a[0] == "w":
        action, data = "write_register", {"address": int(a[1]), "value": int(a[2])}
    elif len(a) == 2 and a[0] == "a" and a[1] in ("start", "abort", "clear_fault"):
        action, data = a[1], {}
    else:
        sys.exit(__doc__)
    q = lambda s: "'" + s.replace("'", "'\\''") + "'"
    subprocess.run(["ssh", "-o", "ConnectTimeout=10", HOST,
                    f"python3 - {NODES} {action} {q(json.dumps(data))}"], input=REMOTE.encode(), check=True)

main(sys.argv[1:])
