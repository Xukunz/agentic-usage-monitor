#!/usr/bin/env bash
# 刻度 · 采集端一键安装 / 升级（Linux / macOS）
#
#   全新安装：curl -fsSL __HUB_URL__/api/collector/install.sh | bash
#   一键升级：curl -fsSL __HUB_URL__/api/collector/install.sh | bash -s -- --upgrade
#
# 同一条命令幂等：检测到已有安装（目录里有 .env）就升级——停服务 → 下载并校验代码包 → 只覆盖代码
# → 依赖有变化才更新 → 增量回填 → 重启服务；否则全新安装。.env、.venv 与 runtime/ 状态永远不会被覆盖。
#
# 参数：--hub-url URL  --token kd_…  --node-name NAME  --install-dir DIR  --upgrade  --skip-backfill  --no-service
# 令牌也可以用环境变量 INGEST_TOKEN 传入；都没有时从终端隐藏输入（不会进入 shell 历史）。
set -euo pipefail

main() {
  local hub_url='__HUB_URL__'
  local token="${INGEST_TOKEN:-}"
  local node_name=""
  local install_dir="${AUM_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/agentic-usage-monitor}"
  local upgrade=0 skip_backfill=0 no_service=0
  local service="${AUM_SERVICE_NAME:-agentic-usage-monitor}"
  local code_files=(collector.py adapters.py requirements-collector.txt version.json)

  while [ $# -gt 0 ]; do
    case "$1" in
      --hub-url) hub_url="${2-}"; shift 2 ;;
      --token) token="${2-}"; shift 2 ;;
      --node-name) node_name="${2-}"; shift 2 ;;
      --install-dir) install_dir="${2-}"; shift 2 ;;
      --upgrade) upgrade=1; shift ;;
      --skip-backfill) skip_backfill=1; shift ;;
      --no-service) no_service=1; shift ;;
      -h | --help) usage; return 0 ;;
      *) die "未知参数：$1（可用 --help 查看）" ;;
    esac
  done

  case "$install_dir" in /*) ;; *) install_dir="$PWD/$install_dir" ;; esac
  local env_file="$install_dir/.env"
  local venv_py="$install_dir/.venv/bin/python"
  local existing=0
  [ -f "$env_file" ] && existing=1
  if [ "$upgrade" = 1 ] && [ "$existing" = 0 ]; then
    die "未找到已有安装（$install_dir/.env）。首次接入请去掉 --upgrade 再运行。"
  fi
  if [ -z "$hub_url" ] && [ "$existing" = 1 ]; then
    hub_url="$(sed -n 's/^[[:space:]]*HUB_URL[[:space:]]*=[[:space:]]*//p' "$env_file" | tail -n1 | tr -d "\"'")"
  fi
  hub_url="${hub_url%/}"
  case "$hub_url" in http://* | https://*) ;; *) die "缺少 Hub 地址，请加上 --hub-url https://你的域名/llm-monitor" ;; esac

  local os_name
  os_name="$(uname -s)"
  local py
  py="$(find_python)" || die "需要 Python 3.10 或更新版本（含 venv 模块）。Debian/Ubuntu：sudo apt install python3 python3-venv；macOS：brew install python"

  local old_version="" mode="install"
  if [ "$existing" = 1 ]; then
    mode="upgrade"
    old_version="$(installed_version "$install_dir")"
    say "检测到已有安装：$install_dir（当前版本 $old_version）"
  else
    say "全新安装到 $install_dir"
    if [ -z "$token" ]; then
      [ -r /dev/tty ] || die "未提供采集令牌：请加上 --token kd_… 或设置环境变量 INGEST_TOKEN"
      printf '粘贴你的采集令牌（网页右上角「接入采集端」复制，输入时不显示）：' >/dev/tty
      IFS= read -rs token </dev/tty || true
      printf '\n' >/dev/tty
    fi
    token="$(printf '%s' "$token" | tr -d '[:space:]')"
    [ -n "$token" ] || die "采集令牌不能为空"
    case "$token" in *[!A-Za-z0-9._~+/=-]*) die "采集令牌格式不对，请从网页重新复制" ;; esac
    [ -n "$node_name" ] || node_name="$(hostname -s 2>/dev/null || hostname)"
    case "$node_name" in "" | *[!A-Za-z0-9._-]*) die "节点名称只能包含字母、数字、点、下划线和短横线：$node_name" ;; esac
  fi

  # 1. 下载并校验代码包（失败时原有安装完全不动）
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  local tmp="$TMP_DIR"
  say "下载代码包：$hub_url/api/collector/bundle.zip"
  fetch "$hub_url/api/collector/version" "$tmp/version.json"
  fetch "$hub_url/api/collector/bundle.zip" "$tmp/bundle.zip"
  local want got new_version
  want="$("$py" -c 'import json,sys; print(json.load(open(sys.argv[1]))["sha256"])' "$tmp/version.json")"
  new_version="$("$py" -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$tmp/version.json")"
  got="$(sha256_of "$tmp/bundle.zip")"
  [ "$want" = "$got" ] || die "代码包校验失败（sha256 不一致），已中止，原有安装未改动"
  mkdir -p "$tmp/x"
  "$py" - "$tmp/bundle.zip" "$tmp/x" "${code_files[@]}" <<'PY'
import sys, zipfile
src, dest, *names = sys.argv[1:]
with zipfile.ZipFile(src) as z:
    for name in names:  # 只取约定的文件名，不按包内路径解压
        with open(f"{dest}/{name}", "wb") as f:
            f.write(z.read(name))
PY
  ok "代码包 $new_version 校验通过（sha256 ${got:0:12}…）"

  # 2. 升级：先停掉后台采集
  if [ "$mode" = upgrade ]; then
    stop_collector "$install_dir" "$service" "$os_name"
  fi

  # 3. 只覆盖代码文件；.env / .venv / runtime/ 原样保留
  mkdir -p "$install_dir/runtime"
  chmod 700 "$install_dir" "$install_dir/runtime" 2>/dev/null || true
  local f
  for f in "${code_files[@]}"; do
    install -m 644 "$tmp/x/$f" "$install_dir/$f"
  done
  ok "代码已更新（${code_files[*]}）"

  # 4. Python 虚拟环境与依赖（依赖清单有变化才重新安装）
  if [ ! -x "$venv_py" ]; then
    say "创建虚拟环境（$("$py" -c 'import sys; print(sys.version.split()[0])')）"
    "$py" -m venv "$install_dir/.venv" || die "创建虚拟环境失败。Debian/Ubuntu 请先 sudo apt install python3-venv"
  fi
  local req_hash stamp="$install_dir/.venv/.collector-requirements.sha256"
  req_hash="$(sha256_of "$install_dir/requirements-collector.txt")"
  if [ "$(cat "$stamp" 2>/dev/null || true)" != "$req_hash" ]; then
    say "安装采集端依赖"
    "$venv_py" -m pip install --disable-pip-version-check -q -r "$install_dir/requirements-collector.txt" || die "依赖安装失败"
    printf '%s\n' "$req_hash" >"$stamp"
    ok "依赖已安装"
  else
    ok "依赖无变化，跳过"
  fi

  # 5. 全新安装：写入 .env（仅本人可读）
  if [ "$mode" = install ]; then
    (
      umask 077
      {
        echo "# 刻度采集端配置（一键安装脚本生成；升级不会覆盖本文件）"
        echo "HUB_URL=$hub_url"
        echo "MACHINE_ID=$node_name"
        echo "INGEST_TOKEN=$token"
        echo "SYNC_SECONDS=60"
      } >"$env_file"
    )
    ok "已写入配置 $env_file（权限 600）"
  fi
  chmod 600 "$env_file"

  # 6. 验证地址与令牌：发送一次心跳
  say "验证与 Hub 的连接"
  if ! (cd "$install_dir" && "$venv_py" collector.py --ping); then
    if [ "$mode" = upgrade ]; then
      start_collector "$install_dir" "$service" "$os_name" "$no_service" || true
      die "心跳上报失败：请检查 $env_file 中的 HUB_URL 与 INGEST_TOKEN"
    fi
    rm -f "$env_file" # 首次安装失败：删掉配置，重新运行时会再次询问令牌
    die "心跳上报失败：请确认 Hub 地址可以访问、令牌复制完整后重新运行"
  fi

  # 7. 升级：增量回填历史耗时与额度快照（只补缺失的数据，可重复执行）
  if [ "$mode" = upgrade ] && [ "$skip_backfill" = 0 ]; then
    say "增量回填历史耗时与额度快照（日志多时需要几分钟）"
    if (cd "$install_dir" && "$venv_py" collector.py --backfill-quotas --backfill-durations); then
      ok "回填完成"
    else
      warn "回填未完成，可稍后重新运行升级命令补齐；不影响正常采集"
    fi
  fi

  # 8. 后台自启并立刻拉起
  start_collector "$install_dir" "$service" "$os_name" "$no_service"

  if [ "$mode" = upgrade ]; then
    ok "升级完成（$old_version → $new_version）"
  else
    ok "安装完成（版本 $new_version）。约一分钟后网页顶栏会出现节点「$node_name」"
  fi
  echo "    安装目录：$install_dir    日志：$install_dir/runtime/collector.log"
  echo "    以后升级：curl -fsSL $hub_url/api/collector/install.sh | bash -s -- --upgrade"
}

TMP_DIR=""

usage() {
  cat <<'EOF'
用法：install.sh [--hub-url URL] [--token kd_…] [--node-name NAME] [--install-dir DIR]
                 [--upgrade] [--skip-backfill] [--no-service]
  已有安装（目录里有 .env）时自动升级：只覆盖代码，保留 .env / .venv / runtime/，并跑增量回填。
EOF
}

say() { printf '\033[36m==>\033[0m %s\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[31m✗ %s\033[0m\n' "$*" >&2
  exit 1
}

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 -o "$2" "$1" || die "下载失败：$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1" || die "下载失败：$1"
  else
    die "需要 curl 或 wget"
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

find_python() {
  local c
  for c in python3.14 python3.13 python3.12 python3.11 python3.10 python3 python; do
    command -v "$c" >/dev/null 2>&1 || continue
    if "$c" -c 'import sys, venv, ensurepip; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
      command -v "$c"
      return 0
    fi
  done
  return 1
}

installed_version() {
  local dir="$1" v=""
  if [ -f "$dir/version.json" ]; then
    v="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$dir/version.json" | head -n1)"
  fi
  if [ -z "$v" ] && [ -f "$dir/collector.py" ]; then
    v="$(sed -n 's/^COLLECTOR_VERSION[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$dir/collector.py" | head -n1)"
  fi
  printf '%s' "${v:-旧版（无版本号）}"
}

has_systemd_user() {
  command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1
}

launchd_label() { printf 'com.agentic-usage-monitor.%s' "$1"; }

# 停止该安装目录下的采集进程：先停服务，再精确结束残留进程（只匹配本目录 .venv 里运行 collector.py 的进程）
stop_collector() {
  local dir="$1" service="$2" os_name="$3"
  if [ "$os_name" = Darwin ]; then
    local plist
    plist="$HOME/Library/LaunchAgents/$(launchd_label "$service").plist"
    [ -f "$plist" ] && launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || true
  elif has_systemd_user && systemctl --user cat "$service.service" >/dev/null 2>&1; then
    systemctl --user stop "$service.service" || true
  fi
  # 先把进程表写进文件再筛选，避免 awk 匹配到自己
  local pids listing="$TMP_DIR/ps.txt"
  ps -eo pid=,args= >"$listing"
  pids="$(awk -v p="$dir/.venv/bin/python" 'index($0, p) && index($0, "collector.py") { print $1 }' "$listing")"
  if [ -n "$pids" ]; then
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true
    sleep 1
  fi
  ok "已停止后台采集"
}

start_collector() {
  local dir="$1" service="$2" os_name="$3" no_service="$4"
  if [ "$no_service" = 1 ]; then
    warn "已按 --no-service 跳过后台服务；手动运行：cd '$dir' && .venv/bin/python collector.py"
    return 0
  fi
  if [ "$os_name" = Darwin ]; then
    local label plist
    label="$(launchd_label "$service")"
    plist="$HOME/Library/LaunchAgents/$label.plist"
    mkdir -p "$HOME/Library/LaunchAgents"
    cat >"$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$dir/.venv/bin/python</string><string>-u</string><string>$dir/collector.py</string></array>
  <key>WorkingDirectory</key><string>$dir</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$dir/runtime/collector.log</string>
  <key>StandardErrorPath</key><string>$dir/runtime/collector.log</string>
</dict></plist>
EOF
    launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist" || die "launchd 加载失败：$plist"
    ok "已注册登录自启（launchd：$label）并启动"
  elif has_systemd_user; then
    local unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    mkdir -p "$unit_dir"
    cat >"$unit_dir/$service.service" <<EOF
[Unit]
Description=Agentic Usage Monitor collector
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$dir
ExecStart="$dir/.venv/bin/python" -u "$dir/collector.py"
Restart=on-failure
RestartSec=10
UMask=0077

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable "$service.service" >/dev/null 2>&1 || true
    systemctl --user restart "$service.service"
    sleep 2
    systemctl --user is-active --quiet "$service.service" || die "服务启动失败：journalctl --user -u $service -n 50"
    ok "已注册开机自启（systemd --user：$service）并启动"
    if command -v loginctl >/dev/null 2>&1 && [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" = no ]; then
      warn "未开启 linger：注销后采集会暂停。需要常驻可运行 loginctl enable-linger $(id -un)"
    fi
  else
    (cd "$dir" && nohup "$dir/.venv/bin/python" -u "$dir/collector.py" >>"$dir/runtime/collector.log" 2>&1 &)
    warn "未检测到 systemd --user：已在后台启动，但不会开机自启（可加到 crontab @reboot）"
  fi
}

main "$@"
