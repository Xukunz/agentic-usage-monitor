"""多用户账号：密码哈希、会话与采集令牌、邀请码，以及账号相关的请求模型（纯函数，不读写数据库）。

密码用标准库 hashlib.scrypt 加盐哈希；会话令牌只把 SHA-256 摘要存进数据库；采集令牌可以随时重置。
"""

import base64
import hashlib
import hmac
import re
import secrets
from functools import cache
from typing import Annotated

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints

from leaderboard import Name

SESSION_COOKIE = "kedu_session"
SESSION_DAYS = 30
# 用 Cookie 鉴权的写请求必须带这个自定义请求头：跨站页面无法在不触发 CORS 预检的情况下伪造它
CSRF_HEADER = "x-requested-with"
CSRF_VALUE = "kedu"

SCRYPT_N, SCRYPT_R, SCRYPT_P = 2**14, 8, 1
SCRYPT_MAXMEM = 64 * 1024 * 1024
PASSWORD_MIN, PASSWORD_MAX = 8, 128

USERNAME_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$"
INVITE_PATTERN = r"^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$"
INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # 去掉易混淆的 0/O、1/I
PREFIX_PATTERN = re.compile(r"(/[A-Za-z0-9._~-]+)+")


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        password.encode(),
        salt=salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        maxmem=SCRYPT_MAXMEM,
        dklen=32,
    )
    return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${_b64(salt)}${_b64(digest)}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, digest = stored.split("$")
        if algo != "scrypt":
            return False
        want = _unb64(digest)
        got = hashlib.scrypt(
            password.encode(),
            salt=_unb64(salt),
            n=int(n),
            r=int(r),
            p=int(p),
            maxmem=SCRYPT_MAXMEM,
            dklen=len(want),
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(got, want)


@cache
def dummy_hash() -> str:
    """用户名不存在时也做一次同等开销的校验，避免按响应时间枚举用户名。"""
    return hash_password(secrets.token_urlsafe(16))


def new_session_token() -> str:
    return secrets.token_urlsafe(32)


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def new_ingest_token() -> str:
    return "kd_" + secrets.token_urlsafe(24)


def new_invite_code() -> str:
    return "-".join(
        "".join(secrets.choice(INVITE_ALPHABET) for _ in range(4)) for _ in range(3)
    )


def new_password() -> str:
    return secrets.token_urlsafe(12)


def cookie_path(prefix: str) -> str:
    """经反向代理子路径（X-Forwarded-Prefix，如 /llm-monitor）访问时，会话 Cookie 只发给这个子路径。"""
    return prefix.rstrip("/") + "/" if PREFIX_PATTERN.fullmatch(prefix) else "/"


Username = Annotated[
    str, StringConstraints(strip_whitespace=True, pattern=USERNAME_PATTERN)
]
Password = Annotated[
    str, StringConstraints(min_length=PASSWORD_MIN, max_length=PASSWORD_MAX)
]


def _upper(v):
    return v.strip().upper() if isinstance(v, str) else v


# 邀请码不区分大小写：先统一转大写再校验格式
InviteCode = Annotated[
    str, BeforeValidator(_upper), StringConstraints(pattern=INVITE_PATTERN)
]


class LoginIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: Annotated[str, StringConstraints(strip_whitespace=True, max_length=64)]
    password: Annotated[str, StringConstraints(max_length=PASSWORD_MAX)]


class RegisterIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    invite_code: InviteCode
    username: Username
    display_name: Name | None = None
    password: Password


class ProfileIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    display_name: Name | None = None
    show_in_leaderboard: bool | None = None
    share_roi: bool | None = None


class PasswordIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    current_password: Annotated[str, StringConstraints(max_length=PASSWORD_MAX)]
    new_password: Password


class InviteIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # None 表示永不过期
    expires_days: Annotated[int, Field(ge=1, le=90)] | None = 7
