"""采集端分发：打包最小代码包（collector.py / adapters.py / 精简依赖 / version.json）并渲染一键安装脚本。

代码包与脚本都不含任何密钥：令牌只在用户自己的电脑上输入或由网页复制。
"""

import hashlib
import io
import json
import os
import re
import threading
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
# 代码包内容：顺序固定，便于得到稳定的哈希
BUNDLE_FILES = ("collector.py", "adapters.py", "requirements-collector.txt")
SCRIPTS = {
    "install.ps1": ROOT / "deploy/collector-install.ps1",
    "install.sh": ROOT / "deploy/collector-install.sh",
}
HUB_PLACEHOLDER = "__HUB_URL__"
VERSION_PLACEHOLDER = "__COLLECTOR_VERSION__"
_VERSION_RE = re.compile(
    r'^COLLECTOR_VERSION\s*=\s*"([0-9A-Za-z.+-]{1,32})"', re.MULTILINE
)
# 注入脚本的 Hub 地址必须是这个形状（不含引号、空白、$、` 等），否则留空让用户自己传 -HubUrl
SAFE_URL = re.compile(
    r"^https?://[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?(/[A-Za-z0-9._~-]{1,64}){0,8}$"
)
_PREFIX = re.compile(r"^(/[A-Za-z0-9._~-]{1,64}){0,8}$")
# 固定的 zip 时间戳：相同内容永远得到相同的 sha256
_ZIP_TIME = (2020, 1, 1, 0, 0, 0)
_lock = threading.Lock()
_cache: dict = {}


def collector_version(root=ROOT):
    m = _VERSION_RE.search((root / "collector.py").read_text(encoding="utf-8"))
    if not m:
        raise RuntimeError("collector.py 缺少 COLLECTOR_VERSION")
    return m.group(1)


def _stamp(root):
    return tuple((name, (root / name).stat().st_mtime_ns) for name in BUNDLE_FILES)


def build_bundle(root=ROOT):
    """返回 {"zip": bytes, "sha256", "version", "build", "files"}；按文件修改时间缓存。"""
    key = (str(root), _stamp(root))
    with _lock:
        if _cache.get("key") == key:
            return _cache["value"]
    contents = {name: (root / name).read_bytes() for name in BUNDLE_FILES}
    files = {name: hashlib.sha256(data).hexdigest() for name, data in contents.items()}
    build = hashlib.sha256(
        "".join(f"{n}:{h}\n" for n, h in files.items()).encode()
    ).hexdigest()[:12]
    version = collector_version(root)
    meta = {"name": "agentic-usage-monitor-collector", "version": version}
    meta |= {"build": build, "files": files}
    contents["version.json"] = (json.dumps(meta, indent=2) + "\n").encode()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in contents.items():
            info = zipfile.ZipInfo(name, _ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, data)
    data = buf.getvalue()
    value = {
        "zip": data,
        "sha256": hashlib.sha256(data).hexdigest(),
        "size": len(data),
        "version": version,
        "build": build,
        "files": [*BUNDLE_FILES, "version.json"],
    }
    with _lock:
        _cache["key"], _cache["value"] = key, value
    return value


def public_base(headers, scheme, host):
    """推断用户访问 Hub 用的地址（经网关时带公网域名与子路径）；可用 PUBLIC_URL 固定。"""
    fixed = os.getenv("PUBLIC_URL", "").strip().rstrip("/")
    if fixed:
        return fixed if SAFE_URL.match(fixed) else ""
    proto = (headers.get("x-forwarded-proto") or scheme or "http").split(",")[0].strip()
    host = (headers.get("x-forwarded-host") or host or "").split(",")[0].strip()
    prefix = (headers.get("x-forwarded-prefix") or "").strip().rstrip("/")
    if proto not in ("http", "https") or not _PREFIX.match(prefix):
        return ""
    url = f"{proto}://{host}{prefix}"
    return url if SAFE_URL.match(url) else ""


def render_script(name, hub_url, root=ROOT):
    path = SCRIPTS[name] if root == ROOT else root / SCRIPTS[name].relative_to(ROOT)
    text = path.read_text(encoding="utf-8")
    if hub_url and not SAFE_URL.match(hub_url):
        hub_url = ""
    return text.replace(HUB_PLACEHOLDER, hub_url).replace(
        VERSION_PLACEHOLDER, collector_version(root)
    )
