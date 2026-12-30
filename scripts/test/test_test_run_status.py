"""Regression cases for recovery from Codex JSONL command events."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_run_status


class TestRunStatus(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.sessions = self.home / "sessions"
        self.sessions.mkdir()
        self.checkout = str((self.home / "checkout with spaces").resolve())

    def event(self, **changes):
        item = {"type": "CommandExecution", "process_id": "73575", "id": "exec-1",
                "cwd": Path(self.checkout).as_uri(), "status": "completed", "exit_code": 0,
                "command": ["/bin/bash", "-lc", "set -o pipefail; SECRET=hidden npm run test:summary:all:parallel -- --e2e 2>&1 | tee secret.log"]}
        item.update(changes)
        return {"type": "event_msg", "payload": {"type": "item_completed", "thread_id": "session-1", "turn_id": "turn-1", "item": item}}

    def write(self, records, name="rollout-date-session-1.jsonl", sid="session-1", root_id=None):
        if root_id is None:
            root_id = sid
        lines = [{"type": "session_meta", "payload": {"id": sid, "session_id": root_id}}] + records
        (self.sessions / name).write_text("".join(json.dumps(line) + "\n" for line in lines))

    def recover(self, session=None):
        return test_run_status.recover(self.home, self.checkout, "73575", session)

    def test_success_and_safe_compound_hint(self):
        self.write([self.event()])
        result = self.recover()
        self.assertEqual(result["result"], "success")
        self.assertEqual(result["wrapper_hint"], "npm run test:summary:all:parallel")
        self.assertNotIn("hidden", json.dumps(result))
        self.assertNotIn("secret.log", json.dumps(result))

    def test_failure_interruption_and_conflict(self):
        for status, code, expected in [("failed", 1, "failure"), ("failed", -1, "unknown"),
                                       ("cancelled", 0, "unknown"), ("failed", 0, "unknown"),
                                       ("completed", None, "unknown")]:
            with self.subTest(status=status, code=code):
                self.write([self.event(status=status, exit_code=code)])
                self.assertEqual(self.recover()["result"], expected)

    def test_exact_checkout_and_selector(self):
        self.write([self.event(cwd=self.checkout + "-other")])
        self.assertEqual(self.recover()["result"], "unknown")
        self.write([self.event()])
        self.assertEqual(self.recover("other-session")["result"], "unknown")
        self.assertEqual(self.recover("session-1")["result"], "success")

    def test_duplicate_and_in_progress_execution_are_ambiguous(self):
        first = self.event()
        self.write([first, self.event(id="exec-2")])
        self.assertEqual(self.recover()["result"], "unknown")
        started = self.event(id="exec-2")
        started["payload"]["type"] = "item_started"
        self.write([first, started])
        self.assertEqual(self.recover()["result"], "unknown")

    def test_unrelated_corruption_does_not_poison_results(self):
        self.write([self.event()])
        (self.sessions / "rollout-date-other.jsonl").write_bytes(b'{broken\n{"type":')
        self.assertEqual(self.recover()["result"], "success")
        self.assertEqual(self.recover("session-1")["result"], "success")

    def test_collision_across_sessions_and_command_only_scope(self):
        self.write([self.event()])
        other = self.event(id="exec-2", command=["/bin/bash", "-lc", "true"])
        other["payload"]["thread_id"] = "session-2"
        self.write([other], name="rollout-date-session-2.jsonl", sid="session-2")
        self.assertEqual(self.recover()["result"], "unknown")
        result = self.recover("session-2")
        self.assertEqual(result["result"], "success")
        self.assertEqual(result["outcome_scope"], "command only; test scope requires confirmation")
        self.assertNotIn("wrapper_hint", result)

    def test_session_metadata_must_match_filename(self):
        self.write([self.event()], sid="wrong-session")
        self.assertEqual(self.recover("session-1")["result"], "unknown")

    def test_distinct_root_session_and_exact_thread(self):
        self.write([self.event()], root_id="root-1")
        self.assertEqual(self.recover("session-1")["result"], "success")
        self.assertEqual(self.recover("root-1")["result"], "unknown")
        other = self.event()
        other["payload"]["thread_id"] = "root-1"
        self.write([self.event(), other], root_id="root-1")
        self.assertEqual(self.recover("session-1")["result"], "unknown")

    def test_malformed_session_metadata_ids(self):
        for sid, root_id in [("bad id", "root-1"), ("session-1", "bad id"),
                             ("session-1", 123), ("session-1", "")]:
            with self.subTest(sid=sid, root_id=root_id):
                self.write([self.event()], sid=sid, root_id=root_id)
                self.assertEqual(self.recover()["result"], "unknown")

    def test_malformed_and_missing_evidence(self):
        self.write([self.event()])
        with (self.sessions / "rollout-date-session-1.jsonl").open("a") as stream:
            stream.write('{"process_id": "73575",')
        self.assertEqual(self.recover()["result"], "unknown")
        self.write([])
        self.assertEqual(self.recover()["result"], "unknown")


if __name__ == "__main__":
    unittest.main()
