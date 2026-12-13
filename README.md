# 刻度 · LLM Monitor

**自托管、多用户的 AI 编程工具用量遥测面板。** 在每台机器上只读扫描 Codex、Claude Code、DeepSeek Harness、Antigravity 的本地日志，汇总到一个 Hub，按 API 等价美金统计用量、实时额度与订阅月回本倍数，并用「跨档位归一化」对比历史订阅月，帮你发现官方是否悄悄削减了额度。好友用邀请码注册自己的账号，各自接入采集端，数据互相隔离，并在站内排行榜上比拼用量。

- 后端：Python 3.11+、FastAPI 单进程、SQLite（WAL），无外部数据库
- 前端：Vite + Preact + TypeScript + Tailwind CSS v4，构建产物只有 `index.html`、`main.js`、`style.css` 三个文件，全部相对路径，可原样挂在反向代理子路径下
- 运行时不需要 Node、CDN 或任何外部服务；只在修改界面时需要 Node 重新构建
- 许可证：[MIT](LICENSE)

## 核心特性

- **多用户账号**：管理员生成邀请码，好友自助注册并登录；概览、详情、会话、节点、额度、档位与速率都严格按账号隔离。每个账号有自己的采集令牌（只能上报、不能读数据，可随时重置），Windows / Linux 采集端可经内网或公网入口上报。会话 Cookie 为 HttpOnly、SameSite=Lax，HTTPS 下加 Secure，密码用 scrypt 加盐哈希。
- **四工具采集**：Codex、Claude Code、DeepSeek Harness、Antigravity。采集端只读本地日志，按文件偏移增量续读，断点原子提交，失败自动重试，上报按事件 ID 幂等去重。
- **多端同步**：Linux（systemd 用户服务）与 Windows（任务计划程序）节点上报到同一个 Hub；顶部节点状态每 15 秒刷新心跳，显示每台机器的系统、最近同步、累计入库数与采集端版本。
- **采集端一键安装 / 升级**：Hub 托管采集端代码包与安装脚本，网页上复制一条 PowerShell 或 `curl | bash` 命令即可接入；同一条命令在已有安装上自动升级（校验 sha256、只覆盖代码、增量回填、重启后台任务），落后版本的节点会提示「有新版本」。
- **实时额度**：5 小时与每周窗口的剩余比例和逐秒倒计时，按已过时间与已用比例外推本窗口是否会提前用尽，并推算「满额价值」（窗口用满时的 API 等价美金）。
- **订阅月与档位历史**：每个工具独立设置订阅刷新日；按生效日期记录升档 / 降档（如 Pro $20 → Max $100），历史月份始终按当时的档位计算，不被后来的换档污染。
- **跨档位防削减对比**：5h 满额按天、周满额按周、等效消耗按订阅月画出走势，并按「每 $1 月费」与「折算 $20 基准档」归一化。低使用率窗口按近似推算保留，官方中途重置与离群窗口自动识别并默认剔除；最近窗口较历史基准下降超过 15% 即提示「疑似削减」。概览页的**订阅性价比横评**把三家包月工具放在同一把尺子上比较。
- **站内排行榜**：开箱即用、零配置，汇总本站所有开启上榜的成员，比较当月或历史月份的总等效美金、各工具消耗结构、总 Token 与回本倍数。榜单只有昵称与月度汇总，不含项目名、路径、会话 ID 或主机名；每个人都可以关闭上榜或单独关闭回本倍数。管理员还可以开启「好友免登录观看链接」，给没有账号的朋友只读看榜。
- **模型速率（tok/s）**：从四个工具的日志里取每轮请求的端到端耗时（请求发出 → 响应完成，含首字延迟），按模型统计加权平均输出速率与中位数；概览有速率榜，各家详情的模型占比和会话逐轮明细也会标出耗时与 tok/s。日志里没有耗时的轮次记为空，不做估算。
- **DeepSeek 峰谷计价**：工作日北京时间峰时按双倍计价（排除中国法定节假日），统计谷时节省与节省率，并画出当天的峰谷时段。
- **定价管理**：每日同步 LiteLLM 基准价；全局基准定价全站共享，由管理员设置本地单价或别名并重算全部历史费用，普通成员只读，排行榜因此口径一致。
- **会话明细**：按关键字、工具、节点、模型、时间筛选和排序，在侧边抽屉（移动端为底部弹层）查看逐轮 Token 与费用。
- **隐私**：Hub 只保存用量元数据（模型、Token、时间、项目名、会话 ID），不保存提示词、回答或 OAuth 凭据。

## 架构

```mermaid
flowchart LR
  subgraph nodes[采集节点]
    direction TB
    LOG[(本地日志<br/>~/.codex · ~/.claude · ~/.dsh · Antigravity)]
    L[Linux · collector.py<br/>systemd 用户服务]
    W[Windows · collector.py<br/>任务计划程序]
    LOG --> L
    LOG --> W
  end
  L -- "POST /api/ingest<br/>Bearer 个人采集令牌" --> H
  W -- "内网 / Tailscale 或公网 ingest 入口" --> H
  H[Hub · hub.py<br/>FastAPI + SQLite WAL<br/>托管 static/ 三个文件]
  H -. 每 24 小时 .-> LL[(LiteLLM 价格表)]
  B1[浏览器 · 直连根路径<br/>账号登录 · 会话 Cookie] --> H
  B2[浏览器 · 公网] --> P[反向代理 /llm-monitor/<br/>路径白名单 + 限速<br/>透传 Cookie 与 Authorization]
  P --> H
```

| 目录 / 文件 | 作用 |
|---|---|
| `hub.py` | Hub：账号与会话、接收上报、按用户统计聚合、订阅月与档位历史、站内排行榜、托管静态页面 |
| `accounts.py` | 密码哈希（scrypt）、会话与令牌生成、账号相关请求模型 |
| `leaderboard.py` | 排行榜口径：月份、脱敏条目、排序与差额（纯函数） |
| `plans.py` | 订阅档位匹配、跨档位归一化与环比「疑似削减」判定（纯函数） |
| `pricing.py` · `pricing_overrides.json` | 价表下载、别名解析、峰谷计价与历史重算 |
| `collector.py` · `adapters.py` | 采集端与四个工具的日志解析器 |
| `schema.sql` | SQLite 表结构（启动时自动建表；旧版单用户库先备份再自动迁移） |
| `frontend/` | 界面源码，`npm run build` 输出到 `static/` |
| `static/` | 已构建的界面（提交在仓库中，部署无需 Node） |
| `deploy/` | systemd 服务模板、环境变量示例、Windows 一键安装脚本 |
| `tests/` | pytest 测试（脱敏临时数据，独立数据库） |

## 快速开始（本机试用）

需要 Python 3.11+。在仓库根目录执行：

```bash
umask 077
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python hub.py
```

首次启动会自动创建管理员 `admin`，随机初始密码写在 `runtime/admin-initial-password.txt`（权限 600，只有本机用户可读），日志里只给出文件路径。打开 <http://127.0.0.1:18765/> 用它登录，然后在右上角头像 →「个人设置」里修改密码，修改后这个文件会自动删除。也可以在首次启动前设置 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 指定管理员账号。

登录后点右上角头像 →「接入采集端」复制自己的采集令牌，另开一个终端执行 `INGEST_TOKEN=<令牌> .venv/bin/python collector.py`（只扫描一次可加 `--once`）。需要跨机访问时请先阅读下面的部署说明。

全部环境变量及说明见 [.env.example](.env.example)。

## Linux 常驻部署（systemd 用户服务）

服务以当前用户运行，便于读取该用户的日志。路径含空格时通过固定的软链接定位应用。Hub 服务模板用 `/usr/bin/curl` 检查网页是否就绪，请先安装 curl。

```bash
umask 077
mkdir -p ~/.local/share ~/.config/llm-monitor ~/.config/systemd/user
ln -s "$PWD" ~/.local/share/llm-monitor   # 首次创建；已存在时请检查其指向
cp -n deploy/hub.env.example ~/.config/llm-monitor/hub.env
cp -n deploy/collector.env.example ~/.config/llm-monitor/collector.env
cp deploy/llm-*.service ~/.config/systemd/user/
chmod 600 ~/.config/llm-monitor/*.env
```

跨机使用时，把 `hub.env` 的 `HOST` 设为本机的内网或 Tailscale 地址，`collector.env` 的 `HUB_URL` 填写同一地址和端口（例如 `http://100.64.0.10:18765`），`INGEST_TOKEN` 填写网页上「接入采集端」里的个人采集令牌。需要公网访问时请放在下文的反向代理之后，不要把 Hub 端口直接暴露到公网。

`API_KEY` 是旧版的全局密钥，现在可选：设置后它等同于管理员（id 1）的凭据，可读写全部接口，旧的采集端不改配置也能继续上报到管理员账号。新部署建议留空，各节点改用个人采集令牌。

```bash
systemctl --user daemon-reload
systemctl --user enable --now llm-hub llm-collector
journalctl --user -u llm-hub -u llm-collector -f
```

修改配置后执行 `systemctl --user restart llm-hub llm-collector`。需要退出登录后继续运行时，可按机器管理策略启用 `loginctl enable-linger "$USER"`。只采集、不运行 Hub 的 Linux 节点只需安装 zstandard 并启用 `llm-collector`。已安装服务时，请勿在同一目录再并发运行手动采集进程。

## 采集端一键安装与升级（Windows / Linux / macOS）

Hub 自带采集端分发：`/api/collector/bundle.zip` 是只含 `collector.py`、`adapters.py`、`requirements-collector.txt`（只有 zstandard）和 `version.json` 的最小代码包，`install.ps1` / `install.sh` 是一键脚本，脚本里的默认 Hub 地址取自用户下载脚本时访问的地址（经反向代理时为公网子路径）。这些文件开源、不含任何密钥，免登录只读。

好友注册后登录网页，点右上角头像 →「接入采集端」，按系统复制命令即可：

```powershell
# Windows（PowerShell 5.1+，无需管理员）：首次安装，运行后按提示粘贴采集令牌（输入时不显示）
& ([scriptblock]::Create((irm 'https://example.com/llm-monitor/api/collector/install.ps1')))
# 已有设备一键升级（不用重填令牌）
& ([scriptblock]::Create((irm 'https://example.com/llm-monitor/api/collector/install.ps1'))) -Upgrade
```

```bash
# Linux / macOS：首次安装（令牌也可用 --token 或环境变量 INGEST_TOKEN 传入）
curl -fsSL https://example.com/llm-monitor/api/collector/install.sh | bash
# 一键升级
curl -fsSL https://example.com/llm-monitor/api/collector/install.sh | bash -s -- --upgrade
```

网页里的「命令中包含我的令牌」开关会把 `-Token` / `--token` 附在命令里（界面打码，复制得到完整命令），粘贴后无需再输入任何内容；令牌会进入 shell 历史，介意时请保持关闭。

**全新安装**：检测 Python 3.10+（Windows 未安装时可选择用 winget 为当前用户安装）→ 在 `%LOCALAPPDATA%\agentic-usage-monitor`（Linux / macOS 为 `~/.local/share/agentic-usage-monitor`）创建独立虚拟环境并安装 zstandard → 下载并校验代码包 → 写入 `.env`（`HUB_URL`、`MACHINE_ID`、`INGEST_TOKEN`，仅当前用户可读）→ 发送一次心跳验证地址与令牌 → 注册后台自启：Windows 为计划任务 `LLM-Monitor-<用户名>`（登录后用 `pythonw.exe` 静默运行，不弹黑框），Linux 为 `systemd --user` 服务 `agentic-usage-monitor`，macOS 为 launchd。首次验证失败会删掉刚写入的 `.env`，重新运行时会再次询问令牌。

**升级**（同一条命令检测到已有安装时自动进入，`-Upgrade` / `--upgrade` 只是强制要求已有安装）：先下载并校验代码包（校验失败直接中止，原有安装不动）→ 停止计划任务 / 服务，并只结束本安装目录 `.venv` 里运行 `collector.py` 的进程 → 只覆盖代码文件，**保留 `.env`、`runtime\windows.json`、`.venv` 与 `runtime/` 里的采集断点** → 依赖清单有变化才重新安装 → 增量回填历史耗时与额度快照（`--backfill-durations`、`--backfill-quotas`，只补缺失数据）→ 心跳验证 → 重新启用并拉起后台任务，输出「升级完成（旧版本 → 新版本）」。中途失败时会把原来的计划任务重新拉起。旧版 `deploy\install.ps1` 装在仓库目录的 Windows 节点也能直接升级：脚本从计划任务找到原目录并原地更新。

| 参数（PowerShell / Bash） | 说明 |
|---|---|
| `-HubUrl` / `--hub-url` | Hub 地址；默认是下载脚本时的地址，升级时也可从已有配置读取 |
| `-Token` / `--token` | 个人采集令牌；不传时隐藏输入（只在全新安装时需要） |
| `-NodeName` / `--node-name` | 节点名，默认电脑名 |
| `-InstallDir` / `--install-dir` | 安装目录；Windows 默认先找已有计划任务的目录 |
| `-Upgrade` / `--upgrade` · `-SkipBackfill` / `--skip-backfill` | 只做升级 · 升级时跳过回填 |
| `--no-service` | （Bash）不注册后台服务 |

采集端版本号定义在 `collector.py` 的 `COLLECTOR_VERSION`，每次上报都会带上；修改采集逻辑后请递增，Hub 重启即托管新版，网页顶栏会给版本落后（或旧版未上报版本号）的节点显示「有新版本」，点击直接打开升级命令。卸载：Windows 在任务计划程序中删除 `LLM-Monitor-<用户名>` 后删除安装目录；Linux 执行 `systemctl --user disable --now agentic-usage-monitor` 后删除安装目录。

不想用一键脚本时，也可以下载代码包解压，把网页上的 `.env` 内容保存到同目录，`pip install -r requirements-collector.txt` 后运行 `python collector.py`；或使用仓库里的 `deploy/install.ps1`、`deploy/llm-collector.service` 手动部署。旧版用 `API_KEY` 安装的节点无需改动，数据继续归管理员账号。

## 通过反向代理子路径公开访问（可选）

界面的所有资源和接口都用相对路径（`./main.js?v=哈希`、`./api/…`），路由使用 `#/overview`、`#/detail/codex` 这样的 hash，因此可以原样挂在任意子路径下。登录由 Hub 自己的账号体系处理，反向代理只需要：

- **不要**再接入统一登录或注入 `Authorization`（注入任何密钥都会让所有访客变成管理员），而是原样透传浏览器的 `Authorization` 与 Hub 的会话 Cookie `kedu_session`；同域其他服务的 Cookie 最好不要转发给 Hub。
- 设置 `X-Forwarded-Prefix`（子路径，用于会话 Cookie 的 `Path`）、`X-Forwarded-Proto https`（HTTPS 下加 `Secure`）和 `X-Real-IP`（真实访客 IP，用于登录限速）。
- 只放行页面、两个静态文件和界面需要的接口；采集端上报、登录 / 注册单独精确匹配并严格限速。
- 关闭内容缓存（`Cache-Control: no-store`），版本更新由 `?v=` 哈希保证。

nginx 示例（白名单之外的路径一律拒绝；在 Cloudflare 等 CDN 之后，请把限速键和 `X-Real-IP` 换成真实访客 IP，例如 `$http_cf_connecting_ip`）：

```nginx
# http 块
limit_req_zone $binary_remote_addr zone=kedu_ingest:1m rate=60r/m;
limit_req_zone $binary_remote_addr zone=kedu_auth:1m rate=10r/m;
limit_req_zone $binary_remote_addr zone=kedu_api:2m rate=300r/m;
map $cookie_kedu_session $kedu_cookie { "" ""; default "kedu_session=$cookie_kedu_session"; }

# server 块（精确匹配优先于下面的前缀规则）
location = /llm-monitor { return 301 /llm-monitor/; }

# 采集端上报：凭个人采集令牌由 Hub 鉴权，只放行 POST，请求体 ≤ 4 MiB
location = /llm-monitor/api/ingest {
    if ($request_method != POST) { return 405; }
    limit_req zone=kedu_ingest burst=60 nodelay;
    limit_req_status 429;
    client_max_body_size 4m;
    proxy_pass http://127.0.0.1:18765/api/ingest;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header Cookie "";
}

# 登录与邀请码注册（Hub 另有按来源与按用户名的失败计数）；register 照此再写一份
location = /llm-monitor/api/auth/login {
    if ($request_method != POST) { return 405; }
    limit_req zone=kedu_auth burst=10 nodelay;
    limit_req_status 429;
    client_max_body_size 4k;
    proxy_pass http://127.0.0.1:18765/api/auth/login;
    proxy_set_header X-Forwarded-Prefix /llm-monitor;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header Cookie $kedu_cookie;
}

location ^~ /llm-monitor/ {
    if ($uri !~ "^/llm-monitor/(main[.]js|style[.]css|api/(summary|nodes|sessions|pricing|refresh|recalculate|subscriptions(/[0-9]{1,9})?|compare/subscriptions|leaderboard(/config)?|tools/(codex|claude_code|deepseek_harness|antigravity)/(detail|subscription|history)|auth/(me|logout)|account/(profile|password|token)|admin/(users|invites(/[A-Za-z0-9-]{1,32})?)))?$") { return 405; }
    if ($request_method !~ "^(GET|HEAD|POST|PUT|DELETE)$") { return 405; }
    limit_req zone=kedu_api burst=150 nodelay;
    limit_req_status 429;
    client_max_body_size 64k;
    proxy_pass http://127.0.0.1:18765/;
    proxy_set_header X-Forwarded-Prefix /llm-monitor;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header Cookie $kedu_cookie;
    add_header Cache-Control "private, no-store, max-age=0" always;
}

# 采集端分发（一键安装脚本与代码包，开源无密钥）：免登录只读，只放行 4 个文件的 GET/HEAD
# http 块另加：limit_req_zone $binary_remote_addr zone=kedu_dist:1m rate=30r/m;
location ^~ /llm-monitor/api/collector/ {
    if ($uri !~ "^/llm-monitor/api/collector/(version|bundle[.]zip|install[.]ps1|install[.]sh)$") { return 404; }
    if ($request_method !~ "^(GET|HEAD)$") { return 405; }
    limit_req zone=kedu_dist burst=20 nodelay;
    limit_req_status 429;
    proxy_pass http://127.0.0.1:18765/api/collector/;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-Prefix /llm-monitor;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
}
```

安装脚本里的默认 Hub 地址由 `X-Forwarded-Proto`、`X-Forwarded-Host`、`X-Forwarded-Prefix` 拼出（形状不安全时留空，让用户自己传地址）；也可以在 `hub.env` 里用 `PUBLIC_URL` 固定。`Authorization` 不做设置即原样透传。所有私密接口未登录时返回 401（前端随即显示登录页），采集令牌访问上报以外的接口返回 403；用会话 Cookie 发起的写请求必须带 `X-Requested-With: kedu` 请求头（前端自动携带），可抵御跨站请求伪造。`tests/test_static_bundle.py` 会检查构建产物调用的接口都在上面的白名单内。

**好友免登录观看（可选）**：只读榜单页 `/board` 与它用到的 `main.js`、`style.css` 不含任何数据；榜单数据只经 `GET /api/leaderboard/public` 返回，由 Hub 按请求头 `X-Room-Token` 校验观看密钥（管理员在「排行榜 → 好友观看链接」里开启）。上面的前缀规则已放行静态文件，再给这两处加精确匹配：

```nginx
# http 块
limit_req_zone $binary_remote_addr zone=kedu_public:1m rate=20r/m;

# server 块
location = /llm-monitor/board {
    if ($request_method !~ "^(GET|HEAD)$") { return 405; }
    proxy_pass http://127.0.0.1:18765/board;
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
    add_header Referrer-Policy no-referrer always;
}
location = /llm-monitor/api/leaderboard/public {
    if ($request_method != GET) { return 405; }
    limit_req zone=kedu_public burst=10 nodelay;
    limit_req_status 429;
    proxy_pass http://127.0.0.1:18765/api/leaderboard/public$is_args$args;
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
}
```

## 多用户与邀请

- **首次登录**：见「快速开始」。管理员初始密码在 `runtime/admin-initial-password.txt`，改密码后自动删除；忘记密码时在服务器上运行 `.venv/bin/python hub.py passwd <用户名>`（交互输入，不进命令历史）。
- **邀请好友**：管理员点右上角头像 →「用户与邀请」→「生成邀请码」（有效期 1 / 7 / 30 天或不过期，只能使用一次），自动复制「注册链接 + 邀请码」发给好友。注册链接形如 `<站点>/#/register?invite=XXXX-XXXX-XXXX`，打开后自动切到注册并填好邀请码。未使用的邀请码可以作废。
- **好友接入**：注册后点右上角头像 →「接入采集端」，按 Windows 或 Linux 的说明配置采集端（见上文）。数据只归自己的账号。
- **隔离**：每个账号只能看到自己的概览、详情、会话、节点、额度、档位与速率；同名的会话 ID、事件 ID 或节点名在不同账号间互不影响。全局基准定价全站共享，只有管理员能修改与重算。
- **删除账号**：`.venv/bin/python hub.py delete-user <用户名>`（会删除该用户的全部用量、额度、心跳、档位、设置与会话；管理员账号不能删除）。
- **从单用户版升级**：启动时检测到旧库会先用 SQLite 在线备份到 `runtime/hub-before-multiuser-<时间>.db`，再在一个事务里迁移：全部历史归管理员（id 1），唯一约束改为按用户，旧排行榜的昵称与「公开回本倍数」设置沿用到管理员。旧的 `API_KEY` 继续等同于管理员，已部署的采集端不用改配置。

## 界面导航

- **用量概览**：今日、本月、历史累计、订阅性价比横评、实时额度、近期趋势与模型平均速率，可按节点查看。
- **各家详情**：切换四个工具；今日、本周、本月、累计和模型占比随所选节点变化，趋势图提供近 14 天、近 12 周、近 12 个月三种粒度。自然周按 Hub 时区从周一算到周日，与账号的 168 小时额度窗口分开统计。订阅制工具下方是本订阅月、额度窗口明细和历史订阅月对比；按量计费的 DeepSeek Harness 只显示本月消耗、峰谷价分布和用量走势，没有档位、刷新日与防削减对比。
- **排行榜**：站内成员的月度用量 PK，见下文「站内排行榜」。
- **会话明细**：额外提供工具和模型筛选，切回概览时这些筛选不生效；抽屉里的逐轮明细列出每轮耗时与 tok/s。
- **定价管理**：管理员维护全局单价、别名并重算历史费用；普通成员只读查看自己用过的模型。
- **右上角头像菜单**：接入采集端（采集令牌与 Windows / Linux 配置说明）、个人设置（昵称、密码、上榜与回本倍数开关）、用户与邀请（仅管理员：生成 / 作废邀请码、一键复制「注册链接 + 邀请码」、查看用户列表）、退出登录。
- 概览与详情可在 API 等价美金和 Token 之间切换，选择保存在浏览器。界面支持浅色 / 深色并适配移动端。
- **节点状态灯**：最近一次心跳距今不足 3 个采集间隔（默认 180 秒）为绿灯，超过显示黄灯，超过 900 秒或从未上报显示红灯；时间以 Hub 为准。没有日志变化时「上次同步 0 条」属正常现象。

## 订阅档位与防削减对比

在「各家详情」的本订阅月卡片上，点击 **当前档位** 胶囊可查看档位历史、新增升 / 降档记录（档位名称、月费、生效日期、备注），点击 **每月 X 日刷新** 可修改订阅刷新日。首次启动时每个工具会写入一条默认档位（Codex「Plus $20」，Claude Code 与 Antigravity「Pro $20」，DeepSeek Harness「API 按量 $0」），生效日为最早用量所在订阅月的首日。DeepSeek Harness 按量计费，没有订阅额度：接口返回 `metered: true`，固定按自然月统计，不接受刷新日修改，界面也不显示档位、刷新日和防削减对比。

「历史周期防削减对比」卡片有三张图：**5 小时满额（按天）**、**每周满额（按周，一根柱一个 7 天窗口）**、**月等效消耗（按订阅月）**。前两张图的虚线是此前历史的基准中位数。实心柱为标准样本，浅色斜纹为近似 / 差分推算，虚线框加警示角标为异常窗口；悬停（移动端点按）可看到每个窗口的时间、使用率、推算依据和异常原因。右上角可在 **原始美金 | 每 $1 月费 | 折算 $20 基准档** 三种口径之间切换；**排除异常/重置窗口** 开关默认开启，关闭后图表、基准、订阅月中位数与环比都改用包含异常的全部窗口（选择保存在浏览器）。

计算口径：

- **订阅月**：按当前刷新日回溯，只列出有用量或额度快照的月份和当前月。订阅月从刷新日 0 点（Hub 时区）开始；短月没有该日期时取月末，下个月仍按原设置计算。
- **档位匹配**：某天的档位 = 生效日期不晚于这一天的最后一条记录；早于首条记录的月份沿用最早档位（界面以 * 标注）。
- **月费**：订阅月内换档时按各档位覆盖的天数加权。**回本倍数 = 订阅月 API 等价美金 ÷ 月费**。
- **窗口识别**：同一工具、额度组的快照按重置时刻聚类，相差 15 分钟以内视为同一窗口（吸收 Codex 每次上报几秒的重置时刻抖动），窗口起点 = 重置时刻 − 窗口长度。窗口按「结束与当前时刻的较早者」归入订阅月，**跨订阅月的窗口不再丢弃**。
- **满额与估算模式**：推算满额 = 窗口内已用美金 ÷ 已用比例，每个窗口带 `estimation_mode`：
  - `standard`：使用率 ≥ 5% 且窗口内全部已定价；
  - `approx`：使用率在 2%–5% 之间（周窗口 ≥ 1.5%），或有待定价记录但已定价 Token 占比 ≥ 90%（按已定价部分推算），或采集始于窗口中途（可能偏低）；
  - `delta_approx`：窗口残缺或中途重置时，在同一窗口内找使用率增量 ≥ 3% 的连续快照对，取增量最大的一对，满额 = 区间美金 ÷（增量 ÷ 100）。
  更低的使用率不出样本。5 小时与周窗口分别统计，不能相加。
- **官方中途重置**（`anomaly_type = mid_window_reset`）：在原定重置时刻之前，使用率较上一次快照回落 ≥ 5 个百分点，或下一个窗口提前出现（重置时刻提前跳变）。能用差分推算挽救的窗口按 `delta_approx` 计入；无法挽救的保留在接口和图表中展示，但默认不参与基准、订阅月中位数与环比。
- **离群窗口**（`anomaly_type = outlier`）：归一化满额低于历史中位数 M 的 0.35 倍或高于 2.5 倍，原因提示「偏离历史中位数过大，疑似残缺窗口或官方重置」，默认同样剔除。M 取全部未剔除窗口（含已挽救的重置窗口）的归一化满额中位数，至少需要 3 个窗口；只用无重置窗口时，频繁被官方提前重置的周窗口样本太少（Codex 17 个周窗口中仅 5 个无重置），基准会失真。为避免把真实的削减或升档当成离群，**同方向连续 ≥ 3 个并延续到最新窗口**的偏离视为水平移动，不标记。
- **细粒度序列**：5h 按自然日（Hub 时区，窗口按观测时刻归日）取当天标准样本的中位数，没有标准样本时用近似样本兜底，并列出每个窗口的明细；周额度每个 7 天窗口一条记录。图表显示最近 30 天与最近 16 周。
- **疑似削减（宽松）**：5h 取最近 3–7 个有效窗口（有效窗口数的一半，介于 1–7）、周额度取最近 1–2 个窗口的中位数，与此前全部历史的中位数比较；两侧各有 1 个以上窗口即给出变动，此前样本少于 3 个时标注「样本较少，仅供参考」，降幅超过 15% 时提示疑似削减。
- **归一化**：每 $1 月费 = 各样本「满额 ÷ 窗口开始当天的档位月费」的中位数（未换档时等于「满额中位数 ÷ 月费」）；折算 $20 基准档 = 每 $1 × 20。月费为 0 的按量档位不做归一化。
- **订阅月环比**：与最近一个样本数达标的更早订阅月比较归一化满额；没有达标月份时退而比较最近一个有样本的月份，只展示不判定。本月与对比月都满足样本门槛（5h ≥ 3 个、周 ≥ 2 个）且降幅超过 15% 时标记 `nerf_warning`。剔除口径与包含异常的口径（`all`、`nerf_warning_all`）都会计算，供开关切换。

**额度历史回填**：Codex 的额度快照来自本地日志里每条 `token_count` 事件的 `rate_limits`，采集端会上报每次使用率或重置时刻变化的轨迹（空闲时 0% 的漂移快照不上报）。升级前的历史只保留了每次扫描的最新一条，可在每台装有 Codex 的节点上运行一次回填（只追加额度快照，不改动断点与用量）：

```bash
set -a && . ~/.config/llm-monitor/collector.env && set +a && .venv/bin/python collector.py --backfill-quotas
```

Windows 节点更新文件后运行 `.venv\Scripts\python.exe collector.py --backfill-quotas`（连接参数读取 `runtime\windows.json`）。Claude Code 与 Antigravity 的额度只能通过官方接口实时查询，没有本地历史，只能从接入之后开始积累。

满额是按 API 等价美金估算的，模型构成、缓存命中率或价表变化也会带来波动，所以界面只提示「疑似」，请结合官方公告判断。修改单价后请「重算历史费用」，满额估算会随之更新。

## 模型速率（tok/s）

每轮的耗时统一按端到端口径记录：请求发出到响应完成，包含首字延迟。各工具的取法：

- **Codex**：本次请求第一条输出之前的最近一条输入记录 → 对应的 `token_count` 事件，只在输出 Token 数与该事件一致时记录。
- **Claude Code**：新版日志里的 `api-request` 时刻 → 该消息最后一个内容块；旧版日志没有请求时刻，记为空。
- **DeepSeek Harness**：同一 turn / step 的 `step/start` → `assistant/message`，重试时重新计时；上下文压缩按 `compactionId` 配对。
- **Antigravity**：生成元数据里的「等待首字」与「生成」两段时长之和。

统计时只取输出不少于 20 Token、单轮速率在 0.5–2000 tok/s 之间的轮次。主展示值是加权平均 `Σ输出 Token ÷ Σ耗时`，悬停可看单轮速率的中位数、有效样本数与总输出；样本少于 10 轮时标注「样本少」。概览和详情的速率都随工具、节点、模型筛选变化。

升级前已入库的轮次没有耗时，可在每台节点上运行一次回填（只补空缺的耗时，不改动断点、用量与已有值）：

```bash
set -a && . ~/.config/llm-monitor/collector.env && set +a && .venv/bin/python collector.py --backfill-durations
```

Windows 节点更新文件后运行 `.venv\Scripts\python.exe collector.py --backfill-durations`。

## 站内排行榜

「排行榜」页按自然月（Hub 时区）比较本站所有开启上榜成员的**等效美金**、**回本倍数**或**总 Token**，可切换当月与历史月份（最近 12 个月）、按单个工具筛选。前三名带名次徽章，自己的行标「我」并高亮；每行有四家工具的消耗结构条（悬停或点按看各工具美金与 Token）、与第一名和与自己的差额、回本倍数和最后活跃时间。不需要任何配置：好友注册并接入采集端、有用量后自动上榜。

榜单只展示这些字段：名次、昵称、月份、等效美金、Token、各工具的美金与 Token、回本倍数（对方开启公开时）、最后活跃时间；成员标识是不可逆的短哈希，不含用户名、项目名、会话 ID 或节点名。在「个人设置」里可以关闭「在排行榜中显示我」（其他人看不到你，你仍可看榜）或单独关闭「公开回本倍数」。

**好友免登录观看**：管理员在「排行榜 → 好友观看链接」里开启后，可复制 `<站点>/board#token=<观看密钥>` 发给没有账号的朋友。对方只看到与站内相同的只读榜单（可切月份、口径、工具和深浅色），没有导航、节点状态和任何设置；密钥放在 `#` 片段里，不会进入网关或 Hub 的访问日志，读取后从地址栏移除、只保存在当前标签页。观看密钥只能读这一个接口；「更换密钥」后旧链接立即失效，关闭后一律返回「未开启」。公网访问需要按上文放行 `/board` 与 public 接口。

回本倍数 = 当月有用量、且月费大于 0 的工具的等效美金 ÷ 这些工具当月的加权月费；按量计费的工具（DeepSeek Harness）计入总美金，但不计入回本倍数。按回本倍数排序时，未公开回本倍数或没有包月工具的成员列在「未参与回本排名」。

## 配置

| 变量 | 默认值与用途 |
|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `18765`。跨机访问时设为内网或 Tailscale 地址；公网请经反向代理 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | 只在数据库里还没有任何用户时生效，用来创建初始管理员。默认 `admin` 与随机密码（写入 `runtime/admin-initial-password.txt`） |
| `API_KEY` | 可选的旧版全局密钥：`Authorization: Bearer <API_KEY>` 等同于管理员，可读写全部接口，供旧采集端与脚本使用。默认为空即不启用 |
| `APP_TIMEZONE` | 系统时区。可设 `America/New_York`、`Asia/Shanghai` 等 IANA 名称 |
| `DB_FILE` / `SYNC_PRICES` | `runtime/hub.db`。`SYNC_PRICES=0` 关闭自动下载价表 |
| `HUB_URL` / `MACHINE_ID` | `http://127.0.0.1:18765` / 主机名。可以是直连地址，也可以是反向代理的公网子路径；每台机器使用不同 ID |
| `INGEST_TOKEN` | 采集端使用的个人采集令牌（网页右上角「接入采集端」）。未设置时回退到 `API_KEY`，即上报到管理员账号 |
| `STATE_FILE` / `SYNC_SECONDS` | 采集端目录下的 `runtime/state.json` / 60 秒。采集端还会读取与 `collector.py` 同目录的 `.env`（一键脚本生成），已有环境变量优先 |
| `HUB_PROXY` | 采集端连接 Hub 是否走系统代理：默认 IP、localhost、单段主机名与 `.ts.net`、`.local`、`.lan` 等内网域名直连，其他域名沿用系统代理；`direct` / `system` 强制指定 |
| `PUBLIC_URL` | Hub 侧可选：固定注入一键安装脚本的 Hub 地址（如 `https://example.com/llm-monitor`）；默认按反向代理请求头推断 |
| `EXPECTED_NODES` / `NODE_ALIASES` | 预期节点 ID（逗号分隔），从未接入的机器也会显示。别名格式 `PC-123=win-pc,server=linux`，只改变顶部显示 |
| `REMOTE_QUOTA` | 设为 0 禁止 Claude Code 与 Antigravity 在线查询额度。多端共用账号时建议只在一个常开节点启用 |
| `CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `DSH_HOME` | 用户目录下的 `.codex`、`.claude`、`.dsh` |
| `ANTIGRAVITY_HOME` | 指向包含 conversations 的根目录。未设置时扫描 `~/.gemini/antigravity`、`~/.gemini/antigravity-cli`、`~/.antigravity`、`~/.config/Antigravity`、`~/.local/share/Antigravity` 及 Windows `APPDATA` / `LOCALAPPDATA` 下的 Antigravity |

同一用户的所有节点视为同一套工具账号（额度取各节点的最新快照）；不同的人请各自注册账号，而不是共用一个。

## 采集与统计口径

- **Codex** 扫描 sessions 与 archived_sessions。按 `total_token_usage` 差分，忽略重复累计值，回退时使用 `last_token_usage`；输入扣除已包含的缓存。只取主额度池的 primary 和 secondary 窗口。采集端与 Hub 都按完整模型名忽略 `codex-auto-review`（不区分大小写），但保留账号额度快照与心跳。
- **Claude Code** 递归读取 projects 和子代理，只取完整的 assistant usage，按 `message.id` 合并流式更新与分叉副本。额度通过 `.credentials.json` 中的 OAuth 访问令牌只向 Anthropic 官方 usage 接口查询：每个节点默认 10 分钟一次，手动刷新由下一次心跳领取，最短间隔 5 分钟，遇到 429 时延长等待。凭据失效请用原 CLI 重新登录。
- **DeepSeek Harness** 解压 sessions 下的 `session.jsonl.zstd` 与 `session.v4.jsonl.zstd`，按 seq、time 和 `data.usage` 记录响应及带 usage 的压缩摘要，兼容 `uncachedInputTokens` 与独立的 `inputTokens`；忽略嵌套流与 projcache 汇总以免重复。没有额度面板。
- **Antigravity** 读取 `conversations/*.db` 中 `gen_metadata.data` 的 Protobuf 生成记录（模型、独立输入、输出、缓存写与读），按关联的 `steps.metadata` 取时间，项目名来自 `conversation_summaries.db`；缺少可关联时间的记录会跳过，也兼容含 timestamp、model、usage 的 JSONL。登录后解析 `agy usage --json` 的分组额度，按 Gemini、Claude/GPT 分别显示 5h 与每周窗口，缺少重置时间时只显示剩余比例。
- **去重与断点**：事件 ID 为 `SHA-256(tool:session_id:event_id)`（管理员沿用这一格式，其他用户在前面加 `u<用户 ID>:`，因此不同账号的同名事件互不覆盖），同一事件保留首次入库的机器归属。首次运行（没有 state.json）会扫描全部可读历史。每次上报最多 500 条、512 KiB，超限自动拆批，单次 HTTP 超时 45 秒；全部成功后才原子提交断点。普通文件按字节偏移续读，zstd 按解压后的偏移续读，有变化的 SQLite 会话重新扫描并幂等入库。恢复空数据库时，先停采集端，再把 state.json 移走后重启以全量重放；不要在节点间共享 state.json。
- **统计**：日、月按 Hub 时区切分。命中率 = 缓存读 ÷（输入 + 缓存读 + 缓存写）。额度使用所有节点的最新快照，额度卡不受节点筛选影响。未知价格显示「待定价」，汇总只包含已知费用；等价估算未计入订阅折扣、上下文阶梯价或缓存时长差异。
- **价表**：启动时及每 24 小时拉取 LiteLLM 基准价并重算，下载失败时保留数据库中的缓存；缺失的缓存单价回退到输入价。`pricing_overrides.json` 只用于初始化缺失的本地条目（默认把 Gemini 内部变体等映射到相应基础型号）。定价管理页可按精确模型 ID 设置别名或四项美元单价，保存即重算全部历史。
- **DeepSeek 峰谷**：Flash / V4 Pro 使用指定的谷价，未指定的缓存写按未命中价计。周末（含调休后的周末）均为谷时；工作日 UTC 01:00–04:00、06:00–10:00（左闭右开）排除中国法定节假日后按双倍计费。日历库超出覆盖年份时无法判断的时段标记为待定价，更新 chinese-calendar 后重算即可。节省率 = 谷时节省金额 ÷ 全部峰谷事件按峰价计算的费用。
- **备份**：项目名、机器名、会话 ID 与账号信息属于私有数据。请使用 SQLite 在线备份，或停服后复制整个 `runtime/` 目录。

## API

除下面注明的公开入口外，所有接口都需要登录：浏览器用会话 Cookie（写请求另需 `X-Requested-With: kedu` 请求头），脚本可用 `Authorization: Bearer <API_KEY>`（等同管理员）。未登录返回 401，权限不足返回 403。所有数据都按当前用户过滤。

| 方法与路径 | 说明 |
|---|---|
| `POST /api/auth/login` · `POST /api/auth/logout` | 登录（`username`、`password`，下发 30 天的会话 Cookie）与退出；公开入口，需要 `X-Requested-With` 请求头，登录按来源与用户名限速 |
| `POST /api/auth/register` | 邀请码注册（`invite_code`、`username`、可选 `display_name`、`password`），成功后直接登录；邀请码无效、已用或过期返回 400，用户名已存在返回 409 |
| `GET /api/auth/me` | 当前用户；管理员仍在使用初始密码时 `initial_password` 为 true |
| `POST /api/account/profile` | 修改昵称、`show_in_leaderboard`、`share_roi` |
| `POST /api/account/password` | `current_password`、`new_password`；成功后其他会话失效 |
| `GET /api/account/token` · `POST /api/account/token` | 查看 / 重置自己的采集令牌 |
| `GET /api/admin/users` | 用户列表与每人的记录数、节点数、最近心跳（仅管理员） |
| `GET /api/admin/invites` · `POST /api/admin/invites` · `DELETE /api/admin/invites/{code}` | 邀请码列表、生成（可选 `expires_days`，1–90 或 null 不过期）、作废未使用的邀请码（仅管理员） |
| `GET /api/summary` | 汇总，可选 `tool`、`machine_id`、`model` |
| `GET /api/nodes` | 自己的节点心跳与状态，含每个节点的 `collector_version`（旧版采集端为 null）与 Hub 托管的最新版本 `collector_latest` |
| `GET /api/sessions` | 会话聚合，可选 `tool`、`machine_id`、`model`；带 `session_id` 时返回逐轮记录 |
| `GET /api/tools/{tool}/detail` | 单工具详情（今日 / 本周 / 本月 / 累计、实时额度、本订阅月），可选 `machine_id` |
| `GET /api/tools/{tool}/subscription` | 刷新日、档位历史、全部历史订阅月、横评行，以及 `granular`（5h 按天 / 周按周的序列、窗口明细与趋势）和 `rules`（估算与异常判定阈值） |
| `POST /api/tools/{tool}/subscription` | `{"day": 15}` 修改刷新日；`{"plan": {...}}` 新增档位；`{"delete_plan": 3}` 删除档位；可组合提交 |
| `GET /api/tools/{tool}/history` | 与上面的 GET 相同 |
| `GET /api/subscriptions` · `POST /api/subscriptions` · `DELETE /api/subscriptions/{id}` | 档位记录的查询、新增和删除。`POST` 需要 `tool`、`plan_name`、`monthly_fee_usd`、`effective_from`，可选 `note` |
| `GET /api/compare/subscriptions` | 四个工具的订阅性价比横评 |
| `GET /api/pricing` · `POST /api/pricing` | 全局价表与本地覆盖；`editable` 表示当前用户能否修改。`POST` 仅管理员 |
| `POST /api/recalculate` · `POST /api/refresh` | 按价表重算全站历史费用（仅管理员）；请求自己的各节点刷新额度（5 分钟冷却）。均接受空 JSON 对象 |
| `GET /api/leaderboard` | 站内榜单，可选 `month=YYYY-MM`、`sort=cost\|roi\|tokens`、`tool=all\|codex\|…`；返回名次、与第一名和与自己的差额、`me`（自己的上榜设置），管理员另有 `board`（观看链接状态与密钥） |
| `POST /api/leaderboard/config` | 仅管理员：`{"enabled": true}` 开关好友观看链接，`{"regenerate_token": true}` 更换观看密钥 |
| `GET /api/leaderboard/public` | **公开的只读观看入口，只认请求头 `X-Room-Token`**（观看密钥）。参数同 `GET /api/leaderboard`；只返回与站内相同的脱敏字段，不含「我」与任何配置。未开启返回 404，密钥错误返回 401，按来源限速 |
| `GET /board` | 只读榜单页面（与主界面同一份 `index.html`） |
| `GET /api/collector/version` | **公开**：最新采集端版本、构建哈希、代码包 `sha256` 与大小 |
| `GET /api/collector/bundle.zip` | **公开**：采集端最小代码包（内容固定时哈希不变，响应头带 `X-Content-SHA256`） |
| `GET /api/collector/install.ps1` · `GET /api/collector/install.sh` | **公开**：一键安装 / 升级脚本，默认 Hub 地址按请求推断。以上 4 个接口支持 HEAD，按来源限速 |
| `POST /api/ingest` | 采集端上报（带 `collector_version`），只认 `Authorization: Bearer <个人采集令牌>`（或 `API_KEY`），不接受会话 Cookie；采集令牌访问其他接口返回 403。事件可带 `duration_ms`（非法值按空处理）；`durations` 列表只给已入库且耗时为空的轮次补值 |

`tool` 取值为 `codex`、`claude_code`、`deepseek_harness`、`antigravity`。`/api/summary` 与 `/api/tools/{tool}/detail` 的 `speed` 字段是按模型的速率统计。

## 前端开发

```bash
cd frontend
npm ci
npm run dev      # 默认把 ./api 代理到 http://127.0.0.1:18765，可用 KEDU_HUB 覆盖；设置 KEDU_API_KEY 时以管理员身份免登录调试
npm run build    # 类型检查后覆盖 static/，重启 Hub 即生效
```

构建脚本会强制检查：输出目录只有 `index.html`、`main.js`、`style.css`；资源引用都是带内容哈希的相对路径；JS 中没有以根路径开头的接口地址。字体子集、品牌图标和网站图标全部内联，不会产生额外文件。图表为内联 SVG，没有图表库依赖。

## 测试

```bash
.venv/bin/python -m pip install -r requirements-test.txt
.venv/bin/python -m pytest -q
```

测试使用脱敏的临时文件和独立数据库，覆盖旧库迁移与自动备份、登录会话与防跨站请求、邀请码注册与防重复使用、多用户数据隔离、采集令牌权限、管理员权限、站内排行榜与隐私开关、采集端代码包与哈希、安装脚本渲染与语法、节点版本上报、采集解析、上报去重、额度窗口、订阅月边界与夏令时、档位生效日期匹配、跨档位归一化、环比与疑似削减判定，以及前端构建产物契约。实际采集时请勿与常驻采集端并发运行 `collector.py --once`。

## 许可证与声明

本项目以 [MIT 许可证](LICENSE) 发布。打包进界面的第三方作品（Preact、Lucide、Inter 字体、品牌图标路径等）及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。OpenAI、Anthropic、DeepSeek、Google 等名称与标志归各自所有者所有，本项目与这些公司没有关联。
