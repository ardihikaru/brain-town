#!/usr/bin/env python3
"""Tell a chat group when a service stops being healthy, and when it is back.

Run every minute from cron on a machine that does NOT share the services' network:

    * * * * * $HOME/outage-alert/outage-alert.py $HOME/outage-alert/config.json

A target is healthy when it answers 200 and, if the answer is JSON with an "ok" field, that field is true. One failed
check says nothing: the message goes out after `failures` in a row (3), again every `remind_hours` (6), and once on
recovery. Failures found in one run share one message. A message that could not be sent is kept and tried next minute.

config.json (mode 600): {"targets": {"Brain Town": "https://..."}, "send": ["/path/to/sender"]}
`send` is run with the text as its last argument and must exit 0 only when the message was accepted.
--dry-run prints messages instead of sending them; the state still moves, so use it with a config of its own.
"""
import datetime
import fcntl
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

KEEP = 20  # unsent messages kept at most


def check(url, timeout=10):
    """Return (problem or None, rejected changes or None)."""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "outage-alert"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            code, body = r.status, r.read(65536)
    except urllib.error.HTTPError as e:
        code, body = e.code, e.read(65536)
    except Exception as e:  # DNS, refused, reset, timeout, TLS
        return "tidak bisa dihubungi (%s)" % type(getattr(e, "reason", None) or e).__name__, None
    try:
        d = json.loads(body)
    except ValueError:
        d = None
    if not isinstance(d, dict):
        d = {}
    rejected = d.get("rejectedChanges")
    waiting = d.get("pending") or d.get("waitingWrites")
    if waiting and (code != 200 or d.get("ok") is False):
        return "database tidak menerima data, %s perubahan menunggu" % waiting, rejected
    if code != 200:
        return "menjawab HTTP %d" % code, rejected
    if d.get("ok") is False:
        return "melaporkan tidak sehat", rejected
    return None, rejected


def clock(t):
    return datetime.datetime.fromtimestamp(t).strftime("%H:%M")


def span(seconds):
    m = max(1, round(seconds / 60))
    return "%d menit" % m if m < 60 else "%d jam %d menit" % divmod(m, 60)


def step(state, results, now, failures=3, remind_hours=6):
    """Move the state by one round of results and return the message to send, or None."""
    down, still, up, refused = [], [], [], []
    for name, (problem, rejected) in results.items():
        s = state.setdefault(name, {"fails": 0, "since": None, "told": None, "rejected": 0})
        if rejected is not None:
            if rejected > s["rejected"]:
                refused.append("%s: %d perubahan ditolak database dan disisihkan" % (name, rejected - s["rejected"]))
            s["rejected"] = rejected  # the service counts from zero after a restart
        if problem is None:
            if s["told"]:
                up.append("%s (gangguan %s)" % (name, span(now - s["since"])))
            s.update(fails=0, since=None, told=None)
            continue
        s["fails"] += 1
        s["since"] = s["since"] or now
        if s["told"] is None and s["fails"] >= failures:
            down.append("%s: %s, sejak %s" % (name, problem, clock(s["since"])))
            s["told"] = now
        elif s["told"] and now - s["told"] >= remind_hours * 3600:
            still.append("%s: %s, sudah %s" % (name, problem, span(now - s["since"])))
            s["told"] = now
    parts = [title + "\n" + "\n".join("- " + x for x in rows) for title, rows in (
        ("🔴 Bermasalah", down), ("🔴 Masih bermasalah", still), ("🟢 Sudah pulih", up), ("🟠 Perlu dicek", refused)) if rows]
    return "\n\n".join(parts) or None


def main(argv):
    dry = "--dry-run" in argv
    paths = [a for a in argv if not a.startswith("--")]
    if len(paths) != 1:
        sys.exit(__doc__)
    with open(paths[0]) as f:
        cfg = json.load(f)
    state_path = paths[0] + ".state"
    lock = open(paths[0] + ".lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return  # the previous minute is still sending
    try:
        with open(state_path) as f:
            saved = json.load(f)
    except (OSError, ValueError):
        saved = {}
    state, unsent = saved.get("targets", {}), saved.get("unsent", [])
    state = {k: v for k, v in state.items() if k in cfg["targets"]}
    results = {name: check(url) for name, url in cfg["targets"].items()}
    msg = step(state, results, time.time(), cfg.get("failures", 3), cfg.get("remind_hours", 6))
    if msg:
        unsent = (unsent + [msg])[-KEEP:]

    def save():
        tmp = state_path + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"targets": state, "unsent": unsent}, f)
        os.replace(tmp, state_path)

    save()  # before sending: a crash must not repeat or forget a message
    while unsent:
        if dry:
            print(unsent[0])
        else:
            try:
                r = subprocess.run(cfg["send"] + [unsent[0]], capture_output=True, text=True, timeout=120)
            except (OSError, subprocess.TimeoutExpired) as e:
                print("send failed: %s" % type(e).__name__, file=sys.stderr)
                return
            if r.returncode != 0:
                print("send failed: %s" % r.stderr.strip()[:300], file=sys.stderr)
                return
        unsent.pop(0)
        save()


if __name__ == "__main__":
    main(sys.argv[1:])
