"""采集端一键安装 / 升级：版本号上报、代码包打包与校验、安装脚本渲染与语法、节点版本展示、旧库平滑加列。"""

import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import zipfile
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

import adapters
import collector
import distribution
import hub
from tests.test_subscription_history import ADMIN_AUTH, ADMIN_KEY, client  # noqa: F401

DIST = (
    "/api/collector/version",
    "/api/collector/bundle.zip",
    "/api/collector/install.ps1",
    "/api/collector/install.sh",
)
GATEWAY = {
    "X-Forwarded-Proto": "https",
    "X-Forwarded-Host": "monitor.example.com",
    "X-Forwarded-Prefix": "/llm-monitor",
}
PUBLIC = "https://monitor.example.com/llm-monitor"


@pytest.fixture(autouse=True)
def fresh_limits(monkeypatch):
    monkeypatch.setattr(hub, "_hits", {})
    monkeypatch.delenv("PUBLIC_URL", raising=False)


@pytest.fixture
def anon(client):  # noqa: F811 - 复用同一个 Hub，只是不带任何凭据
    return TestClient(hub.app)


def unzip(data):
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        return {name: z.read(name) for name in z.namelist()}


def test_version_and_bundle_are_public_consistent_and_minimal(anon):
    v = anon.get("/api/collector/version")
    assert v.status_code == 200 and v.headers["cache-control"] == "no-store"
    meta = v.json()
    assert meta["version"] == collector.COLLECTOR_VERSION
    assert re.fullmatch(r"[0-9a-f]{64}", meta["sha256"])

    r = anon.get("/api/collector/bundle.zip")
    assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
    assert hashlib.sha256(r.content).hexdigest() == meta["sha256"]
    assert r.headers["x-content-sha256"] == meta["sha256"]
    assert len(r.content) == meta["size"]
    # 内容固定：两次打包得到同一个哈希
    assert anon.get("/api/collector/bundle.zip").content == r.content

    files = unzip(r.content)
    assert sorted(files) == sorted(
        ["collector.py", "adapters.py", "requirements-collector.txt", "version.json"]
    )
    assert sorted(meta["files"]) == sorted(files)
    for name in ("collector.py", "adapters.py", "requirements-collector.txt"):
        assert files[name] == (distribution.ROOT / name).read_bytes()
    info = json.loads(files["version.json"])
    assert info["version"] == meta["version"] and info["build"] == meta["build"]
    assert (
        info["files"]["collector.py"]
        == hashlib.sha256(files["collector.py"]).hexdigest()
    )
    # 只装采集端依赖，不带后端重依赖
    req = files["requirements-collector.txt"].decode()
    assert "zstandard" in req
    for heavy in ("fastapi", "uvicorn", "tzlocal", "chinese"):
        assert heavy not in req.lower()
    # 不含任何敏感文件或密钥
    for name, data in files.items():
        assert not re.search(r"\.(env|db|sqlite|log)$|state\.json|windows\.json", name)
        text = data.decode()
        assert ADMIN_KEY not in text
        assert not re.search(r"\bkd_[A-Za-z0-9_-]{20,}", text)
        assert not re.search(r"(?m)^(API_KEY|INGEST_TOKEN|ADMIN_PASSWORD)=\S", text)


def test_dist_endpoints_need_no_login_and_are_read_only(anon):
    for path in DIST:
        assert anon.get(path).status_code == 200, path
        head = anon.head(path)
        assert head.status_code == 200 and head.content == b"", path
        assert anon.post(path, json={}).status_code in (403, 405), path
    # 其余接口仍然需要登录
    assert anon.get("/api/nodes").status_code == 401
    assert anon.get("/api/collector/other").status_code == 401


def test_dist_endpoints_are_rate_limited(anon, monkeypatch):
    monkeypatch.setattr(hub, "COLLECTOR_LIMIT", (3, 60.0))
    codes = [anon.get("/api/collector/version").status_code for _ in range(5)]
    assert codes == [200, 200, 200, 429, 429]


def test_install_scripts_get_public_hub_url_and_version(anon):
    for name in ("install.ps1", "install.sh"):
        r = anon.get(f"/api/collector/{name}", headers=GATEWAY)
        assert r.status_code == 200
        assert r.headers["content-type"].startswith("text/plain; charset=utf-8")
        text = r.text
        assert "__HUB_URL__" not in text and "__COLLECTOR_VERSION__" not in text
        assert f"{PUBLIC}/api/collector/install" in text
    ps1 = anon.get("/api/collector/install.ps1", headers=GATEWAY).text
    assert f"[string]$HubUrl = '{PUBLIC}'" in ps1
    sh = anon.get("/api/collector/install.sh", headers=GATEWAY).text
    assert f"local hub_url='{PUBLIC}'" in sh


@pytest.mark.parametrize(
    "headers",
    [
        {"X-Forwarded-Host": "evil.example.com'; rm -rf ~; '"},
        {"X-Forwarded-Host": "a.example.com", "X-Forwarded-Prefix": "/$(whoami)"},
        {"X-Forwarded-Proto": "javascript"},
        {"X-Forwarded-Host": "x.example.com`calc`"},
    ],
)
def test_unsafe_forwarded_headers_never_reach_the_script(anon, headers):
    for name in ("install.ps1", "install.sh"):
        text = anon.get(f"/api/collector/{name}", headers=headers).text
        assert "evil" not in text and "whoami" not in text
        assert "javascript" not in text and "calc" not in text
        # 地址留空：脚本会要求用户自己传 -HubUrl / --hub-url
        assert "$HubUrl = ''" in text or "local hub_url=''" in text


def test_public_url_env_pins_the_injected_address(anon, monkeypatch):
    monkeypatch.setenv("PUBLIC_URL", "https://pinned.example.org/kedu/")
    text = anon.get("/api/collector/install.sh", headers=GATEWAY).text
    assert "local hub_url='https://pinned.example.org/kedu'" in text


def test_install_sh_syntax(anon):
    text = anon.get("/api/collector/install.sh", headers=GATEWAY).text
    assert text.startswith("#!/usr/bin/env bash\n")
    r = subprocess.run(
        ["bash", "-n"], check=False, input=text, text=True, capture_output=True
    )
    assert r.returncode == 0, r.stderr
    # 整个脚本包在 main 里、最后一行才执行：curl | bash 下载中断时不会执行半截脚本
    assert text.rstrip().endswith('main "$@"')
    if shutil.which("shellcheck"):
        r = subprocess.run(
            ["shellcheck", "-s", "bash", "-"],
            check=False,
            input=text,
            text=True,
            capture_output=True,
        )
        assert r.returncode == 0, r.stdout


def ps_tokens_balanced(text):
    """PowerShell 结构检查（本机无 pwsh 时）：去掉注释与字符串后括号必须配对。"""
    stack, pairs = [], {")": "(", "}": "{", "]": "["}
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch == "#":
            i = text.find("\n", i)
            i = n if i < 0 else i
            continue
        if ch == "'":
            i += 1
            while i < n:
                if text[i] == "'" and text[i + 1 : i + 2] == "'":
                    i += 2
                    continue
                if text[i] == "'":
                    break
                i += 1
        elif ch == '"':
            # 双引号字符串里的 $( … ) 子表达式本身也要配对，这里整体跳过到收尾引号
            i += 1
            depth = 0
            while i < n:
                c = text[i]
                if c == "`":
                    i += 2
                    continue
                if text.startswith("$(", i):
                    depth += 1
                    i += 2
                    continue
                if c == ")" and depth:
                    depth -= 1
                elif c == '"' and not depth:
                    break
                i += 1
        elif ch in "({[":
            stack.append((ch, text.count("\n", 0, i) + 1))
        elif ch in ")}]":
            assert stack and stack[-1][0] == pairs[ch], (
                f"line {text.count(chr(10), 0, i) + 1}: 多余的 {ch}"
            )
            stack.pop()
        i += 1
    assert not stack, f"未闭合：{stack}"


def test_install_ps1_structure(anon):
    text = anon.get("/api/collector/install.ps1", headers=GATEWAY).text
    ps_tokens_balanced(text)
    params = re.search(r"param\((.*?)\n\)", text, re.DOTALL).group(1)
    for name in (
        "HubUrl",
        "Token",
        "NodeName",
        "InstallDir",
        "Upgrade",
        "SkipBackfill",
    ):
        assert f"${name}" in params
    assert "LOCALAPPDATA" in text and "'agentic-usage-monitor'" in text
    # 经 irm | scriptblock 运行：脚本里的 exit 会关掉用户的 PowerShell 窗口
    code = "\n".join(line.split("#")[0] for line in text.splitlines())
    assert not re.search(r"(?im)^\s*exit\b|[;}]\s*exit\b", code)
    # 精准结束进程：只认本安装目录 .venv 的启动器及其子进程，且命令行含 collector.py
    assert "StartsWith($venv" in text and "ParentProcessId" in text
    # 升级保留 .env / windows.json，只复制代码文件
    assert re.search(r"Copy-Item .*\$CodeFiles|foreach \(\$f in \$CodeFiles\)", text)
    assert "--backfill-quotas --backfill-durations" in text
    assert "Get-FileHash" in text and "sha256" in text
    # 后台静默运行：计划任务用 pythonw.exe
    assert "pythonw.exe') -Argument 'collector.py'" in text
    if shutil.which("pwsh"):
        script = (
            "$e=$null;[void][System.Management.Automation.Language.Parser]::ParseInput("
            "[Console]::In.ReadToEnd(),[ref]$null,[ref]$e);if($e){$e;exit 1}"
        )
        r = subprocess.run(
            ["pwsh", "-NoProfile", "-Command", script],
            check=False,
            input=text,
            text=True,
            capture_output=True,
        )
        assert r.returncode == 0, r.stdout + r.stderr


def test_ps_checker_catches_broken_scripts():
    ps_tokens_balanced('if ($a) { Write-Host "x $($b.Count) }" }')
    with pytest.raises(AssertionError):
        ps_tokens_balanced("if ($a) { Write-Host 'x' ")
    with pytest.raises(AssertionError):
        ps_tokens_balanced("foreach ($x in $y)) { }")


def beat(c, machine, version=None):
    body = {"machine_id": machine, "os": "Windows", "events": []}
    if version is not None:
        body["collector_version"] = version
    return c.post("/api/ingest", json=body)


def test_nodes_report_collector_version(client):  # noqa: F811
    assert beat(client, "new-pc", collector.COLLECTOR_VERSION).status_code == 200
    assert beat(client, "old-pc").status_code == 200
    r = client.get("/api/nodes").json()
    assert r["collector_latest"] == collector.COLLECTOR_VERSION
    versions = {n["machine_id"]: n["collector_version"] for n in r["nodes"]}
    assert versions == {"new-pc": collector.COLLECTOR_VERSION, "old-pc": None}
    # 升级后下一次心跳即更新版本号
    assert beat(client, "old-pc", "1.2.0").status_code == 200
    versions = {
        n["machine_id"]: n["collector_version"]
        for n in client.get("/api/nodes").json()["nodes"]
    }
    assert versions["old-pc"] == "1.2.0"
    for bad in ("1.2.0; drop", "x" * 40, ""):
        assert beat(client, "bad", bad).status_code == 422


def test_collector_sends_its_version(monkeypatch):
    sent = []
    monkeypatch.setattr(
        collector, "send", lambda body: sent.append(json.loads(body)) or {}
    )
    collector.post([], [], None)
    assert sent[0]["collector_version"] == collector.COLLECTOR_VERSION
    assert distribution.collector_version() == collector.COLLECTOR_VERSION


def test_existing_database_gains_version_column_without_losing_rows(
    tmp_path, monkeypatch
):
    path = tmp_path / "hub.db"
    schema = (
        (hub.ROOT / "schema.sql").read_text().replace(" collector_version TEXT,\n", "")
    )
    with sqlite3.connect(path) as db:
        db.executescript(schema)
        db.execute(
            "insert into agent_heartbeats(user_id,machine_id,os,last_seen_at,last_sync_count,status)"
            " values(1,'win-old','Windows','2026-01-01T00:00:00+00:00',5,'online')"
        )
        cols = [r[1] for r in db.execute("pragma table_info(agent_heartbeats)")]
        assert "collector_version" not in cols
    monkeypatch.setenv("SYNC_PRICES", "0")
    monkeypatch.setattr(hub, "DB", path)
    monkeypatch.setattr(hub, "KEY", ADMIN_KEY)
    monkeypatch.setattr(hub, "TZ", ZoneInfo("America/New_York"))
    with TestClient(hub.app, headers=ADMIN_AUTH) as c:
        [node] = c.get("/api/nodes").json()["nodes"]
        assert node["machine_id"] == "win-old" and node["last_sync_count"] == 5
        assert node["collector_version"] is None
    # 不是多用户迁移：不产生额外备份
    assert not list(tmp_path.glob("hub-before-*.db"))


def test_collector_reads_env_file_without_overriding_real_env(tmp_path, monkeypatch):
    f = tmp_path / ".env"
    f.write_text(
        "# comment\nHUB_URL=https://hub.example.com/x\nMACHINE_ID='pc-1'\n"
        "SYNC_SECONDS=30\nbroken line\n",
        encoding="utf-8",
    )
    monkeypatch.delenv("HUB_URL", raising=False)
    monkeypatch.delenv("MACHINE_ID", raising=False)
    monkeypatch.setenv("SYNC_SECONDS", "90")
    collector.load_env_file(f)
    assert os.environ["HUB_URL"] == "https://hub.example.com/x"
    assert os.environ["MACHINE_ID"] == "pc-1"
    assert os.environ["SYNC_SECONDS"] == "90"  # 已有环境变量优先


@pytest.mark.parametrize(
    ("url", "direct"),
    [
        ("http://127.0.0.1:18765", True),
        ("http://100.64.0.10:18765", True),
        ("http://localhost:18765", True),
        ("http://hub-box:18765", True),
        ("http://hub.tail1234.ts.net", True),
        ("https://www.example.com/llm-monitor", False),
    ],
)
def test_hub_proxy_choice(monkeypatch, url, direct):
    monkeypatch.delenv("HUB_PROXY", raising=False)
    assert collector.direct_host(url) is direct
    monkeypatch.setenv("HUB_PROXY", "direct")
    assert collector.direct_host(url) is True
    monkeypatch.setenv("HUB_PROXY", "system")
    assert collector.direct_host(url) is False


@pytest.mark.parametrize(
    "text",
    [
        "2026-07-01T00:00:00Z",
        "2026-07-01T00:00:00.123Z",
        "2026-07-01T00:00:00.123456789+00:00",
        "2026-07-01T08:00:00.5+08:00",
    ],
)
def test_iso_parsing_is_python310_compatible(text):
    assert datetime.fromisoformat(adapters.compat_iso(text)) == datetime.fromisoformat(
        text
    )
    assert adapters.iso(text) == adapters.iso(datetime.fromisoformat(text))
