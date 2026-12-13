"""前端构建产物契约：公网反向代理按白名单只放行 index.html、main.js、style.css 三个静态文件，
且页面挂在 /llm-monitor/ 子路径下，所有资源和接口都必须是相对路径。"""

import hashlib
import re
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient

import hub

ADMIN_KEY = "test-admin-key"  # 测试用假密钥：Bearer API_KEY 视为管理员
ADMIN_AUTH = {"Authorization": "Bearer " + ADMIN_KEY}

STATIC = Path(__file__).resolve().parents[1] / "static"


def read(name):
    return (STATIC / name).read_text(encoding="utf-8")


def test_static_dir_holds_only_whitelisted_files():
    assert sorted(p.name for p in STATIC.iterdir()) == [
        "index.html",
        "main.js",
        "style.css",
    ]


def test_index_references_are_relative_and_versioned():
    html = read("index.html")
    digest = hashlib.sha256(
        (STATIC / "main.js").read_bytes() + (STATIC / "style.css").read_bytes()
    ).hexdigest()[:10]
    assert f'src="./main.js?v={digest}"' in html
    assert f'href="./style.css?v={digest}"' in html
    # 根路径引用会绕过 /llm-monitor/ 前缀
    assert not re.search(r'(?:src|href)="/(?!/)', html)
    # Cloudflare Rocket Loader 不得改写模块脚本
    assert re.search(r'<script type="module" data-cfasync="false"', html)


def test_bundle_has_no_root_relative_api_or_asset_paths():
    js = read("main.js")
    css = read("style.css")
    assert not re.search(r"[\"'`]/api/", js)
    assert '"./api/"' in js or "'./api/'" in js or "`./api/`" in js
    assert not re.search(r"url\(\s*['\"]?/(?!/)", css)


def test_bundle_only_calls_gateway_whitelisted_endpoints():
    # 公网网关按白名单只放行界面需要的接口（见 README 的 nginx 示例）；档位、历史与横评都经由
    # tools/{tool}/subscription，前端不直接调用 subscriptions、compare 与 history，也不调用上报入口
    js = read("main.js")
    for path in (
        "compare/subscriptions",
        "/history",
        "api/subscriptions",
        "ingest",
        "leaderboard/sync",
        "leaderboard/entries",
    ):
        assert path not in js, path
    assert "/subscription" in js
    assert "leaderboard/config" in js and "leaderboard?" in js
    # 账号体系：登录、邀请码注册、会话、个人设置、采集令牌与管理员接口
    for path in (
        "auth/login",
        "auth/register",
        "auth/logout",
        "auth/me",
        "account/profile",
        "account/password",
        "account/token",
        "admin/users",
        "admin/invites",
    ):
        assert path in js, path
    # 会话 Cookie 写请求统一携带防跨站请求头；前端不保存、不发送任何 Bearer 密钥
    assert "X-Requested-With" in js and "Bearer" not in js
    # 好友免登录观看只调用 leaderboard/public，并通过 X-Room-Token 请求头携带观看密钥
    assert "leaderboard/public?" in js and "X-Room-Token" in js
    # 「接入采集端」抽屉：一键安装 / 升级命令指向 Hub 托管的脚本与代码包（只是展示文本，页面不请求）
    for text in (
        "/api/collector/install.ps1",
        "/api/collector/install.sh",
        "/api/collector/bundle.zip",
        "[scriptblock]::Create((irm '",
        " -Upgrade",
        "-s -- --upgrade",
    ):
        assert text in js, text


def test_hub_serves_bundle(tmp_path, monkeypatch):
    monkeypatch.setenv("SYNC_PRICES", "0")
    monkeypatch.setattr(hub, "DB", tmp_path / "test.db")
    monkeypatch.setattr(hub, "KEY", ADMIN_KEY)
    monkeypatch.setattr(hub, "TZ", ZoneInfo("America/New_York"))
    with TestClient(hub.app, headers=ADMIN_AUTH) as c:
        r = c.get("/")
        assert r.status_code == 200 and "text/html" in r.headers["content-type"]
        assert '<div id="app">' in r.text
        for name, kind in (("main.js", "javascript"), ("style.css", "text/css")):
            r = c.get(f"/{name}?v=test")
            assert r.status_code == 200 and kind in r.headers["content-type"], name
