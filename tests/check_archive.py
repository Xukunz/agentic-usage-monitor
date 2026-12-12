"""Run with python tests/check_archive.py runtime/windows-collector.zip.

Execute the extracted agent in a fresh simulated home against a local HTTP
receiver. No production data, accounts, credentials, or network are needed.
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
from collections import Counter
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from zipfile import ZipFile

import zstandard


class Receiver(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert (
            self.path == "/api/ingest"
            and self.headers["Authorization"] == "Bearer test"
        )
        length = int(self.headers["content-length"])
        data = json.loads(self.rfile.read(length))
        assert len(data["events"]) + len(data["quotas"]) <= 500 and length <= 524288
        self.server.received.append((data, length))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"refresh":0}')


def write(home, relative, records):
    path = home / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = b"".join((json.dumps(r) + "\n").encode() for r in records)
    path.write_bytes(
        zstandard.ZstdCompressor().compress(raw) if path.suffix == ".zstd" else raw
    )


def check(home, server):
    with ZipFile(sys.argv[1]) as archive:
        assert archive.testzip() is None
        assert set(archive.namelist()) == {
            "windows-collector/" + s
            for s in [
                "adapters.py",
                "collector.py",
                "deploy/install.ps1",
                "deploy/install.bat",
                "README.md",
            ]
        }
        archive.extractall(home)
    root = home / "windows-collector"
    ts = "2023-02-01T01:00:00Z"
    for folder in ("sessions", "archived_sessions"):
        write(
            home,
            f".codex/{folder}/2023/rollout-test.jsonl",
            [
                {
                    "type": "session_meta",
                    "payload": {"id": folder, "cwd": r"C:\work\demo"},
                },
                {"type": "turn_context", "payload": {"model": "codex"}},
                {
                    "type": "event_msg",
                    "timestamp": ts,
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "last_token_usage": {"input_tokens": 2, "output_tokens": 3}
                        },
                    },
                },
            ],
        )

    def msg(i):
        return {
            "type": "assistant",
            "sessionId": "claude",
            "timestamp": ts,
            "message": {
                "model": "opus",
                "id": str(i),
                "usage": {"input_tokens": 1, "output_tokens": 3},
            },
        }

    write(
        home,
        ".claude/projects/C--demo/subagents/test.jsonl",
        (msg(i) for i in range(1201)),
    )
    write(
        home,
        ".dsh/sessions/proj/session.v4.jsonl.zstd",
        [
            {"type": "session", "id": "test"},
            {
                "type": "assistant/message",
                "time": 1675200000000,
                "seq": 1,
                "data": {
                    "model": "deepseek-flash",
                    "usage": {"inputTokens": 1, "outputTokens": 2},
                },
            },
        ],
    )
    write(
        home,
        "AppData/Roaming/Antigravity/logs/test.jsonl",
        [
            {
                "timestamp": ts,
                "model": "gemini",
                "id": "a",
                "usage": {"input_tokens": 1, "output_tokens": 2},
            }
        ],
    )
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper() in {"PATH", "SYSTEMROOT", "TEMP", "TMP", "WINDIR"}
    }
    env.update(
        HOME=str(home),
        USERPROFILE=str(home),
        APPDATA=str(home / "AppData/Roaming"),
        REMOTE_QUOTA="0",
        HUB_URL=f"http://127.0.0.1:{server.server_port}",
        API_KEY="test",
        MACHINE_ID="win-pc",
    )
    for n in [1205, 0, 1]:
        server.received = []
        if n == 1:
            write(home, ".claude/projects/C--demo/test2.jsonl", [msg(1201)])
        subprocess.run(
            [sys.executable, "collector.py", "--once"],
            cwd=root,
            env=env,
            check=True,
            timeout=30,
        )
        events = [e for d, _ in server.received for e in d["events"]]
        sizes = [len(d["events"]) for d, _ in server.received if d["events"]]
        assert len(events) == n and server.received[-1][0]["last_sync_count"] == n
        if n == 1205:
            assert sizes == [500, 500, 205]
            assert Counter(e["tool"] for e in events) == {
                "codex": 2,
                "claude_code": 1201,
                "deepseek_harness": 1,
                "antigravity": 1,
            }
        print("batches", sizes, "max bytes", max(l for _, l in server.received))


if __name__ == "__main__":
    with (
        tempfile.TemporaryDirectory() as tmp,
        HTTPServer(("127.0.0.1", 0), Receiver) as srv,
    ):
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            check(Path(tmp), srv)
        finally:
            srv.shutdown()
