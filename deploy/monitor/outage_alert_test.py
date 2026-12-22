#!/usr/bin/env python3
"""python3 deploy/monitor/outage_alert_test.py"""
import http.server
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "outage-alert.py")
spec = importlib.util.spec_from_file_location("oa", SCRIPT)
oa = importlib.util.module_from_spec(spec)
spec.loader.exec_module(oa)

BAD, GOOD = ("menjawab HTTP 503", None), (None, None)


class Step(unittest.TestCase):
    def run_all(self, seq, every=60):
        state, out = {}, []
        for i, r in enumerate(seq):
            out.append(oa.step(state, {"A": r}, 1000 + i * every))
        return out

    def test_a_short_outage_is_silent(self):
        self.assertEqual(self.run_all([BAD, BAD, GOOD, BAD, BAD, GOOD]), [None] * 6)

    def test_one_message_down_and_one_up(self):
        out = self.run_all([GOOD] + [BAD] * 10 + [GOOD, GOOD])
        self.assertEqual([i for i, m in enumerate(out) if m], [3, 11])
        self.assertIn("Bermasalah", out[3])
        self.assertIn("A (gangguan 10 menit)", out[11])

    def test_a_reminder_every_six_hours(self):
        out = self.run_all([BAD] * (13 * 60))
        self.assertEqual([i for i, m in enumerate(out) if m], [2, 362, 722])

    def test_targets_share_a_message(self):
        state = {}
        for i in range(3):
            m = oa.step(state, {"A": BAD, "B": BAD, "C": GOOD}, 1000 + i)
        self.assertEqual(m.count("- "), 2)

    def test_refused_changes_are_told_once_and_survive_a_restart(self):
        out = self.run_all([(None, 0), (None, 2), (None, 2), (None, 0), (None, 1)])
        self.assertEqual([bool(m) for m in out], [False, True, False, False, True])


class EndToEnd(unittest.TestCase):
    def test_check_send_retry_and_recovery(self):
        answer = {"code": 503, "body": {"ok": False, "pending": 7}}

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(answer["code"])
                self.end_headers()
                self.wfile.write(json.dumps(answer["body"]).encode())

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        with tempfile.TemporaryDirectory() as d:
            sender, sent, broken = (os.path.join(d, x) for x in ("send.sh", "sent", "broken"))
            with open(sender, "w") as f:
                f.write('#!/bin/sh\n[ -e "%s" ] && exit 1\nprintf "%%s\\n=\\n" "$1" >> "%s"\n' % (broken, sent))
            os.chmod(sender, 0o700)
            cfg = os.path.join(d, "c.json")
            with open(cfg, "w") as f:
                json.dump({"targets": {"T": "http://127.0.0.1:%d/" % srv.server_port}, "send": [sender]}, f)
            run = lambda: subprocess.run([sys.executable, SCRIPT, cfg], check=True, capture_output=True)

            def read():
                if not os.path.exists(sent):
                    return ""
                with open(sent) as f:
                    return f.read()

            open(broken, "w").close()
            for _ in range(4):
                run()
            self.assertEqual(read(), "")  # the gateway is down too: kept
            os.remove(broken)
            run()
            self.assertEqual(read().count("="), 1)
            self.assertIn("7 perubahan menunggu", read())
            answer.update(code=200, body={"ok": True, "pending": 0})
            run()
            run()
            self.assertEqual(read().count("="), 2)
            self.assertIn("pulih", read())


if __name__ == "__main__":
    unittest.main()
