#!/usr/bin/env python3
"""EM32DX battery and wake log, run by cron every minute on the Tesserae host.

    batterylog.py [device-id]      # default em32dx_96cdee
    TESSERAE_DATA=~/tesserae/data/core   (Tesserae's data/core directory)
    EM32DX_LOG_DIR=~/em32dx-install      (where battery.log and battery.state live)

Appends one line to battery.log (times in UTC) for every new check-in of
the panel (device_status.json changes) and every new client_log line the app
sends (its start report). Reads Tesserae's data files read-only; keeps its
place in battery.state so a reboot or a missed minute loses nothing.
"""
import json
import os
import sqlite3
import sys
import time

DEVICE = sys.argv[1] if len(sys.argv) > 1 else "em32dx_96cdee"
DATA = os.path.expanduser(os.environ.get("TESSERAE_DATA", "~/tesserae/data/core"))
HERE = os.path.expanduser(os.environ.get("EM32DX_LOG_DIR", "~/em32dx-install"))
LOG = os.path.join(HERE, "battery.log")
STATE = os.path.join(HERE, "battery.state")


def hms(ts):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(ts)) if ts else "-"


def main():
    try:
        with open(STATE) as f:
            st = json.load(f)
    except (OSError, ValueError):
        st = {"received_at": 0, "event_id": 0}
    out = []

    try:
        with open(os.path.join(DATA, "device_status.json")) as f:
            ds = json.load(f)
        d = ds.get("devices", ds)[DEVICE]
        rec = d.get("received_at") or 0
        if rec > st["received_at"]:
            p = d.get("parsed", {})
            tel = {}
            try:
                with open(os.path.join(DATA, "device_telemetry.json")) as f:
                    tel = json.load(f)["devices"][DEVICE]
            except (OSError, ValueError, KeyError):
                pass
            out.append((rec, "checkin battery=%s%% charging=%s fw=%s next=%ss predicted=%s" % (
                p.get("battery_pct"), p.get("charging"), p.get("fw_version"),
                tel.get("last_sleep_interval_s"), hms(tel.get("predicted_next_wake_at")))))
            st["received_at"] = rec
    except (OSError, ValueError, KeyError) as e:
        out.append((time.time(), "status unreadable: %r" % e))

    try:
        db = sqlite3.connect("file:%s?mode=ro" % os.path.join(DATA, "events.db"), uri=True, timeout=10)
        rows = db.execute(
            "select id, timestamp, coalesce(error, '') from events where source = ? and target = 'client_log' and id > ? order by id",
            (DEVICE, st["event_id"])).fetchall()
        for eid, ts, msg in rows:
            msg = msg.replace('scheduledWake=ERR TypeMismatchError: invalid parameter ', '').replace('networkStandby="OFF" ', '')
            out.append((ts, "app " + msg))
            st["event_id"] = eid
        db.close()
    except sqlite3.Error as e:
        out.append((time.time(), "events unreadable: %r" % e))

    if out:
        with open(LOG, "a") as f:
            for ts, line in sorted(out):
                f.write("%s %s\n" % (hms(ts), line))
    with open(STATE + ".tmp", "w") as f:
        json.dump(st, f)
    os.replace(STATE + ".tmp", STATE)


if __name__ == "__main__":
    main()
