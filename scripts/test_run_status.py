#!/usr/bin/env python3
"""Recover a command execution result from Codex session JSONL, without writing state."""

import argparse
import json
import mmap
import os
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit


def checkout_path(value):
    if not isinstance(value, str) or not value:
        return None
    if value.startswith("file:"):
        uri = urlsplit(value)
        if uri.scheme != "file" or uri.netloc not in ("", "localhost") or uri.query or uri.fragment:
            return None
        value = unquote(uri.path)
    if not os.path.isabs(value):
        return None
    return os.path.realpath(value)


def wrapper_hint(command):
    if not isinstance(command, list) or not all(isinstance(v, str) for v in command):
        return None
    pattern = r"(?<![\w:-])npm\s+run\s+(test:summary:[a-z0-9][a-z0-9:-]{0,80})(?![\w:-])"
    names = set(re.findall(pattern, " ".join(command)))
    return "npm run " + names.pop() if len(names) == 1 else None


def valid_id(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9-]{1,128}", value) is not None


def candidate_records(path, pattern, session_id):
    """Yield candidate records, validating session metadata only when needed."""
    with path.open("rb") as stream:
        if os.fstat(stream.fileno()).st_size == 0:
            return
        with mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
            sid = None
            position = 0
            while match := pattern.search(data, position):
                start = data.rfind(b"\n", 0, match.start()) + 1
                end = data.find(b"\n", match.end())
                if end == -1:
                    end = len(data)
                position = end + 1
                if sid is None:
                    first_end = data.find(b"\n")
                    if first_end == -1:
                        first_end = len(data)
                    first = json.loads(data[:first_end])
                    meta = first.get("payload", {}) if first.get("type") == "session_meta" else {}
                    sid = meta.get("id")
                    # The metadata session_id may identify a different root session.
                    if (not valid_id(sid) or (meta.get("session_id") is not None
                                              and not valid_id(meta["session_id"]))
                            or (session_id is not None and sid != session_id)):
                        raise ValueError("invalid session metadata")
                yield sid, json.loads(data[start:end])


def recover(home, checkout, process_id, session_id=None):
    result = {
        "result": "unknown", "process_id": process_id,
        "outcome_scope": "command only; test scope requires confirmation",
    }
    matches = []
    executions = set()
    incomplete = False
    sessions = home / "sessions"
    if not sessions.is_dir():
        result["reason"] = "session directory unavailable"
        return result

    # Compile once, matching the field itself and an exact quoted or numeric ID.
    encoded_id = re.escape(process_id.encode("ascii"))
    pattern = re.compile(
        rb'"process_id"[ \t\r]*:[ \t\r]*(?:"' + encoded_id + rb'"|'
        + encoded_id + rb'(?![0-9.eE]))'
    )

    def walk_error(_error):
        nonlocal incomplete
        incomplete = True

    for base in (sessions, home / "archived_sessions"):
        if not base.exists():
            continue
        for directory, _, names in os.walk(base, onerror=walk_error):
            for name in names:
                if not name.endswith(".jsonl"):
                    continue
                if session_id and not (name.startswith("rollout-") and
                                       name.endswith("-" + session_id + ".jsonl")):
                    continue
                path = Path(directory) / name
                try:
                    for sid, record in candidate_records(path, pattern, session_id):
                        if not isinstance(record, dict) or record.get("type") != "event_msg":
                            continue
                        payload = record.get("payload")
                        if not isinstance(payload, dict):
                            incomplete = True
                            continue
                        item = payload.get("item")
                        if (not isinstance(item, dict) or
                                str(item.get("process_id")) != process_id or
                                item.get("type") != "CommandExecution"):
                            continue
                        cwd = checkout_path(item.get("cwd"))
                        if cwd is None:
                            incomplete = True
                            continue
                        if cwd != checkout:
                            continue
                        turn_id = payload.get("turn_id")
                        item_id = item.get("id")
                        if (payload.get("thread_id") != sid or not valid_id(turn_id)
                                or not valid_id(item_id)):
                            incomplete = True
                            continue
                        if payload.get("type") in ("item_started", "item_updated", "item_completed"):
                            executions.add((sid, turn_id, item_id))
                        if payload.get("type") == "item_completed":
                            matches.append((sid, payload, item))
                except (OSError, UnicodeError, ValueError, AttributeError):
                    incomplete = True
    if incomplete:
        result["reason"] = "incomplete or malformed session evidence"
    elif len(matches) != 1 or len(executions) != 1:
        result["reason"] = "no completed execution found" if not matches else "ambiguous executions"
    else:
        sid, payload, item = matches[0]
        result.update(session_id=sid, turn_id=payload["turn_id"], item_id=item["id"])
        hint = wrapper_hint(item.get("command"))
        if hint:
            result["wrapper_hint"] = hint
        status, code = item.get("status"), item.get("exit_code")
        consistent = ((status == "completed" and code == 0) or
                      (status == "failed" and code > 0)) if type(code) is int else False
        if consistent:
            result.update(result="success" if code == 0 else "failure", status=status, exit_code=code)
        else:
            result["reason"] = "interrupted, missing, or conflicting completion status"
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--process-id", required=True, help="Codex process ID")
    parser.add_argument("--session-id", help="Restrict to the exact Codex thread ID")
    parser.add_argument("--cwd", default=os.getcwd(), help="Target checkout (default: current directory)")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9]+", args.process_id):
        parser.error("--process-id must contain digits only")
    if args.session_id and not re.fullmatch(r"[A-Za-z0-9-]+", args.session_id):
        parser.error("invalid --session-id")
    checkout = checkout_path(os.path.abspath(args.cwd))
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser()
    result = recover(home, checkout, args.process_id, args.session_id)
    print(json.dumps(result, sort_keys=True))
    return {"success": 0, "failure": 1, "unknown": 2}[result["result"]]


if __name__ == "__main__":
    raise SystemExit(main())
