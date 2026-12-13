# 刻度 · LLM Monitor

**自托管的 AI 编程工具用量遥测面板。** 在每台机器上只读扫描 Codex、Claude Code、DeepSeek Harness、Antigravity 的本地日志，汇总到一个 Hub，按 API 等价美金统计用量、实时额度与订阅月回本倍数，并用「跨档位归一化」对比历史订阅月，帮你发现官方是否悄悄削减了额度。

- 后端：Python 3.11+、FastAPI 单进程、SQLite（WAL），无外部数据库
- 前端：Vite + Preact + TypeScript + Tailwind CSS v4，构建产物只有 `index.html`、`main.js`、`style.css` 三个文件，全部相对路径，可原样挂在反向代理子路径下
- 运行时不需要 Node、CDN 或任何外部服务；只在修改界面时需要 Node 重新构建
- 许可证：[MIT](LICENSE)

## 核心特性

- **四工具采集**：Codex、Claude Code、DeepSeek Harness、Antigravity。采集端只读本地日志，按文件偏移增量续读，断点原子提交，失败自动重试，上报按事件 ID 幂等去重。
- **多端同步**：Linux（systemd 用户服务）与 Windows（任务计划程序）节点上报到同一个 Hub；顶部节点状态每 15 秒刷新心跳，显示每台机器的系统、最近同步与累计入库数。
- **实时额度**：5 小时与每周窗口的剩余比例和逐秒倒计时，按已过时间与已用比例外推本窗口是否会提前用尽，并推算「满额价值」（窗口用满时的 API 等价美金）。
- **订阅月与档位历史**：每个工具独立设置订阅刷新日；按生效日期记录升档 / 降档（如 Pro $20 → Max $100），历史月份始终按当时的档位计算，不被后来的换档污染。
- **跨档位防削减对比**：5h 满额按天、周满额按周、等效消耗按订阅月画出走势，并按「每 $1 月费」与「折算 $20 基准档」归一化。低使用率窗口按近似推算保留，官方中途重置与离群窗口自动识别并默认剔除；最近窗口较历史基准下降超过 15% 即提示「疑似削减」。概览页的**订阅性价比横评**把三家包月工具放在同一把尺子上比较。
- **联机排行榜**：与好友比较本月的总等效美金、各工具消耗结构与回本倍数。一台 Hub 做房主，其他人的 Hub 每 5 分钟推送一次脱敏后的月度汇总；房间密钥与 API_KEY 完全隔离，联机数据不含项目名、路径、会话 ID 或主机名。房主可以把「好友免登录观看链接」发给只想看榜的朋友，对方不用登录统一入口就能看只读榜单。
- **模型速率（tok/s）**：从四个工具的日志里取每轮请求的端到端耗时（请求发出 → 响应完成，含首字延迟），按模型统计加权平均输出速率与中位数；概览有速率榜，各家详情的模型占比和会话逐轮明细也会标出耗时与 tok/s。日志里没有耗时的轮次记为空，不做估算。
- **DeepSeek 峰谷计价**：工作日北京时间峰时按双倍计价（排除中国法定节假日），统计谷时节省与节省率，并画出当天的峰谷时段。
- **定价管理**：每日同步 LiteLLM 基准价，可为任意模型设置本地单价或别名，保存后重算全部历史费用。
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
  L -- "POST /api/ingest<br/>Bearer API_KEY" --> H
  W -- "内网 / Tailscale" --> H
  H[Hub · hub.py<br/>FastAPI + SQLite WAL<br/>托管 static/ 三个文件]
  H -. 每 24 小时 .-> LL[(LiteLLM 价格表)]
  B1[浏览器 · 直连根路径<br/>sessionStorage 保存密钥] --> H
  B2[浏览器 · 公网] --> P[反向代理 /llm-monitor/<br/>白名单 + 身份认证<br/>认证后注入 Bearer]
  P --> H
```

| 目录 / 文件 | 作用 |
|---|---|
| `hub.py` | Hub：接收上报、统计聚合、订阅月与档位历史、托管静态页面 |
| `plans.py` | 订阅档位匹配、跨档位归一化与环比「疑似削减」判定（纯函数） |
| `pricing.py` · `pricing_overrides.json` | 价表下载、别名解析、峰谷计价与历史重算 |
| `collector.py` · `adapters.py` | 采集端与四个工具的日志解析器 |
| `schema.sql` | SQLite 表结构（启动时自动建表） |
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

另开一个终端执行 `.venv/bin/python collector.py`（只扫描一次可加 `--once`），然后打开 <http://127.0.0.1:18765/>。默认只监听本机回环地址且不鉴权；启用鉴权后点击「密钥」输入，浏览器只在 sessionStorage 中保存。需要跨机访问时请先阅读下面的部署说明并设置 `API_KEY`。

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

跨机使用时，把 `hub.env` 的 `HOST` 设为本机的内网或 Tailscale 地址，`collector.env` 的 `HUB_URL` 填写同一地址和端口（例如 `http://100.64.0.10:18765`），两边配置相同的随机 `API_KEY`。密钥同时拥有读取、上报和修改定价的权限：只让可信节点通过加密网络访问，不要把 Hub 端口直接暴露到公网。

```bash
systemctl --user daemon-reload
systemctl --user enable --now llm-hub llm-collector
journalctl --user -u llm-hub -u llm-collector -f
```

修改配置后执行 `systemctl --user restart llm-hub llm-collector`。需要退出登录后继续运行时，可按机器管理策略启用 `loginctl enable-linger "$USER"`。只采集、不运行 Hub 的 Linux 节点只需安装 zstandard 并启用 `llm-collector`。已安装服务时，请勿在同一目录再并发运行手动采集进程。

## Windows 采集端

1. 安装 Python 3.11+（带 `py` 启动器，或把 `python` 加入 PATH），确认这台电脑能访问 Hub 的内网地址。
2. 把仓库克隆或解压到当前用户的固定目录，双击 `deploy\install.bat`，按提示输入 Hub URL、API_KEY 和节点名（例如 `win-pc`）。
3. 脚本会创建虚拟环境、安装 zstandard，并以当前用户注册计划任务 `LLM-Monitor-<用户名>`：立即用 `pythonw.exe` 在后台运行，之后每次登录自动启动。可在 Hub 顶部节点状态或 `runtime\collector.log` 确认。连接参数以明文保存在 `runtime\windows.json`，脚本会收紧 runtime 目录的 ACL，请勿同步或分享该目录。
4. 更换配置时重新运行安装脚本；在任务计划程序中停止并删除对应任务即可取消自启。自定义日志路径请设置用户环境变量后重新登录（`runtime\windows.json` 中的连接参数优先于环境变量）。

## 通过反向代理子路径公开访问（可选）

界面的所有资源和接口都用相对路径（`./main.js?v=哈希`、`./api/…`），路由使用 `#/overview`、`#/detail/codex` 这样的 hash，因此可以原样挂在任意子路径下。推荐做法：

- 代理先完成你自己的身份认证（统一登录、Basic Auth、零信任网关等），再**移除前缀**并**注入** `Authorization: Bearer <API_KEY>`；前端检测到自己不在根路径时不会再要求输入密钥，登录过期时刷新页面交给代理重新认证。
- 只放行页面、两个静态文件和界面需要的接口，**不要放行 `/api/ingest`**：采集端只走内网直连地址，不能填写公网 URL。
- 关闭内容缓存（`Cache-Control: no-store`），版本更新由 `?v=` 哈希保证。

nginx 示例（白名单之外的路径一律拒绝）：

```nginx
location = /llm-monitor { return 301 /llm-monitor/; }

location ~ ^/llm-monitor/(main[.]js|style[.]css|api/(summary|nodes|sessions|pricing|refresh|recalculate|leaderboard(/config)?|tools/(codex|claude_code|deepseek_harness|antigravity)/(detail|subscription)))?$ {
    # 在这里接入你的身份认证，例如 auth_request /auth;
    rewrite ^/llm-monitor/(.*)$ /$1 break;
    proxy_pass http://127.0.0.1:18765;
    proxy_set_header Authorization "Bearer <API_KEY>";
    add_header Cache-Control "no-store" always;
}

location /llm-monitor/ { return 404; }
```

订阅档位、历史订阅月和横评数据都经由已在白名单内的 `tools/{tool}/subscription` 返回；排行榜页面只用 `leaderboard` 与 `leaderboard/config`（移除成员也走 POST，代理不必放行 DELETE）。`tests/test_static_bundle.py` 会检查构建产物没有调用白名单以外的接口。

**让公网上的好友加入排行榜（可选）**：好友的 Hub 需要能 POST 到你的 `/api/leaderboard/sync`。这个入口**不经过**你的统一登录、**不注入** API_KEY，由 Hub 自己校验房间密钥；只放行 POST，并限制体积与频率：

```nginx
# http 块
limit_req_zone $binary_remote_addr zone=lb_sync:1m rate=20r/m;  # 在 Cloudflare 等 CDN 之后请改用真实访客 IP

# server 块（精确匹配优先于上面的前缀规则）
location = /llm-monitor/api/leaderboard/sync {
    if ($request_method != POST) { return 405; }
    limit_req zone=lb_sync burst=10 nodelay;
    limit_req_status 429;
    client_max_body_size 16k;
    proxy_pass http://127.0.0.1:18765/api/leaderboard/sync;
    proxy_set_header Cookie "";
}
```

好友只在同一内网（如 Tailscale）时不需要这一步，直接填写 Hub 的内网地址即可。

**好友免登录观看（可选）**：只读榜单页 `/board` 与它用到的 `main.js`、`style.css` 不含任何数据，可以不经登录放行；榜单数据只经 `GET /api/leaderboard/public` 返回，由 Hub 按请求头 `X-Room-Token` 校验房间密钥。三处都要写成精确匹配，否则会落进上面需要登录的前缀规则：

```nginx
# http 块
limit_req_zone $binary_remote_addr zone=lb_public:1m rate=20r/m;

# server 块
location = /llm-monitor/board {
    if ($request_method !~ "^(GET|HEAD)$") { return 405; }
    proxy_pass http://127.0.0.1:18765/board;
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
    add_header Referrer-Policy no-referrer always;
}
location = /llm-monitor/main.js   { proxy_pass http://127.0.0.1:18765/main.js;   proxy_set_header Authorization ""; proxy_set_header Cookie ""; }
location = /llm-monitor/style.css { proxy_pass http://127.0.0.1:18765/style.css; proxy_set_header Authorization ""; proxy_set_header Cookie ""; }
location = /llm-monitor/api/leaderboard/public {
    if ($request_method != GET) { return 405; }
    limit_req zone=lb_public burst=10 nodelay;
    limit_req_status 429;
    proxy_pass http://127.0.0.1:18765/api/leaderboard/public$is_args$args;
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
}
```

## 界面导航

- **用量概览**：今日、本月、历史累计、订阅性价比横评、实时额度、近期趋势与模型平均速率，可按节点查看。
- **各家详情**：切换四个工具；今日、本周、本月、累计和模型占比随所选节点变化，趋势图提供近 14 天、近 12 周、近 12 个月三种粒度。自然周按 Hub 时区从周一算到周日，与账号的 168 小时额度窗口分开统计。订阅制工具下方是本订阅月、额度窗口明细和历史订阅月对比；按量计费的 DeepSeek Harness 只显示本月消耗、峰谷价分布和用量走势，没有档位、刷新日与防削减对比。
- **排行榜**：联机好友的本月用量 PK，见下文「联机排行榜」。
- **会话明细**：额外提供工具和模型筛选，切回概览时这些筛选不生效；抽屉里的逐轮明细列出每轮耗时与 tok/s。
- **定价管理**：维护单价、别名，重算历史费用。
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

## 联机排行榜

「排行榜」页按自然月（Hub 时区）比较联机成员的**本月等效美金**、**回本倍数**或**总 Token**，可切换月份、按单个工具筛选。前三名带名次徽章，自己的行高亮；每行有四家工具的消耗结构条（悬停或点按看各工具美金与 Token）、与第一名和与自己的差额、回本倍数和最后同步时间。

开启方法：「排行榜 → 联机设置」。

- **作为房主**：开启联机后自动生成房间密钥，点「复制邀请信息」把「房间地址 + 密钥」发给好友。房间地址默认取当前页面地址；好友不在同一内网时，请改成公网地址并按上文配置反向代理的联机入口。房主可以在设置里移除成员；对方仍持有密钥时会在下次同步重新出现，如需拒绝请「重置密钥」。
- **好友免登录观看**：房主的联机设置里有「好友免登录观看链接」（`<房间地址>/board#token=<房间密钥>`）。对方打开后只看到只读榜单（可切月份、口径、工具和深浅色），没有导航、节点状态和任何设置；密钥从地址栏移除，只保存在当前标签页。公网访问需要按上文放行 `/board` 与 public 接口。这个链接里就是房间密钥，拿到的人也能以成员身份加入房间（不能冒充他人），只发给信任的朋友；「重置密钥」后旧链接立即失效。
- **加入好友房间**：粘贴好友发来的邀请文字（自动填好地址与密钥），点「保存并测试连通性」。之后 Hub 在后台每 5 分钟（可改为 15 分钟或 1 小时）推送一次本机最近 3 个自然月的汇总，同时拉回房间榜单；页面上的「立即同步」会马上推送一次。换房间或切换模式时会清空旧房间的成员记录。

联机只交换这些字段：成员标识（随机生成）、昵称、月份、等效美金、Token、各工具的美金与 Token、月费与回本倍数（可在设置里关闭公开）、更新时间。房主按严格的字段白名单校验，多出任何字段（如项目名、会话 ID、主机名）整条拒收；单次请求体不超过 16 KiB、最多 3 个月；每个来源每分钟最多 30 次；房间最多 50 人；成员不能冒用房主的标识。房间密钥只用于 `/api/leaderboard/sync`，不能访问其他接口，也不能设置成与 API_KEY 相同。

回本倍数 = 当月有用量、且月费大于 0 的工具的等效美金 ÷ 这些工具当月的加权月费；按量计费的工具（DeepSeek Harness）计入总美金，但不计入回本倍数。按回本倍数排序时，未公开月费或没有包月工具的成员列在「未参与排名」。

## 配置

| 变量 | 默认值与用途 |
|---|---|
| `HOST` / `PORT` | `127.0.0.1` / `18765`。通过 hub.py 启动且绑定非回环地址时必须设置 `API_KEY` |
| `API_KEY` | 默认为空，只适合可信本机。所有 API 使用 `Authorization: Bearer` 鉴权 |
| `APP_TIMEZONE` | 系统时区。可设 `America/New_York`、`Asia/Shanghai` 等 IANA 名称 |
| `DB_FILE` / `SYNC_PRICES` | `runtime/hub.db`。`SYNC_PRICES=0` 关闭自动下载价表 |
| `LEADERBOARD_SYNC` | 默认 1。设为 0 时 Hub 不在后台定时向好友房间推送（「立即同步」仍可用） |
| `HUB_URL` / `MACHINE_ID` | `http://127.0.0.1:18765` / 主机名。每台机器使用不同 ID |
| `STATE_FILE` / `SYNC_SECONDS` | `runtime/state.json` / 60 秒 |
| `EXPECTED_NODES` / `NODE_ALIASES` | 预期节点 ID（逗号分隔），从未接入的机器也会显示。别名格式 `PC-123=win-pc,server=linux`，只改变顶部显示 |
| `REMOTE_QUOTA` | 设为 0 禁止 Claude Code 与 Antigravity 在线查询额度。多端共用账号时建议只在一个常开节点启用 |
| `CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `DSH_HOME` | 用户目录下的 `.codex`、`.claude`、`.dsh` |
| `ANTIGRAVITY_HOME` | 指向包含 conversations 的根目录。未设置时扫描 `~/.gemini/antigravity`、`~/.gemini/antigravity-cli`、`~/.antigravity`、`~/.config/Antigravity`、`~/.local/share/Antigravity` 及 Windows `APPDATA` / `LOCALAPPDATA` 下的 Antigravity |

默认每个工具的所有节点使用同一账号；不同账号请分别部署 Hub。

## 采集与统计口径

- **Codex** 扫描 sessions 与 archived_sessions。按 `total_token_usage` 差分，忽略重复累计值，回退时使用 `last_token_usage`；输入扣除已包含的缓存。只取主额度池的 primary 和 secondary 窗口。采集端与 Hub 都按完整模型名忽略 `codex-auto-review`（不区分大小写），但保留账号额度快照与心跳。
- **Claude Code** 递归读取 projects 和子代理，只取完整的 assistant usage，按 `message.id` 合并流式更新与分叉副本。额度通过 `.credentials.json` 中的 OAuth 访问令牌只向 Anthropic 官方 usage 接口查询：每个节点默认 10 分钟一次，手动刷新由下一次心跳领取，最短间隔 5 分钟，遇到 429 时延长等待。凭据失效请用原 CLI 重新登录。
- **DeepSeek Harness** 解压 sessions 下的 `session.jsonl.zstd` 与 `session.v4.jsonl.zstd`，按 seq、time 和 `data.usage` 记录响应及带 usage 的压缩摘要，兼容 `uncachedInputTokens` 与独立的 `inputTokens`；忽略嵌套流与 projcache 汇总以免重复。没有额度面板。
- **Antigravity** 读取 `conversations/*.db` 中 `gen_metadata.data` 的 Protobuf 生成记录（模型、独立输入、输出、缓存写与读），按关联的 `steps.metadata` 取时间，项目名来自 `conversation_summaries.db`；缺少可关联时间的记录会跳过，也兼容含 timestamp、model、usage 的 JSONL。登录后解析 `agy usage --json` 的分组额度，按 Gemini、Claude/GPT 分别显示 5h 与每周窗口，缺少重置时间时只显示剩余比例。
- **去重与断点**：事件 ID 为 `SHA-256(tool:session_id:event_id)`，同一事件保留首次入库的机器归属。首次运行（没有 state.json）会扫描全部可读历史。每次上报最多 500 条、512 KiB，超限自动拆批，单次 HTTP 超时 45 秒；全部成功后才原子提交断点。普通文件按字节偏移续读，zstd 按解压后的偏移续读，有变化的 SQLite 会话重新扫描并幂等入库。恢复空数据库时，先停采集端，再把 state.json 移走后重启以全量重放；不要在节点间共享 state.json。
- **统计**：日、月按 Hub 时区切分。命中率 = 缓存读 ÷（输入 + 缓存读 + 缓存写）。额度使用所有节点的最新快照，额度卡不受节点筛选影响。未知价格显示「待定价」，汇总只包含已知费用；等价估算未计入订阅折扣、上下文阶梯价或缓存时长差异。
- **价表**：启动时及每 24 小时拉取 LiteLLM 基准价并重算，下载失败时保留数据库中的缓存；缺失的缓存单价回退到输入价。`pricing_overrides.json` 只用于初始化缺失的本地条目（默认把 Gemini 内部变体等映射到相应基础型号）。定价管理页可按精确模型 ID 设置别名或四项美元单价，保存即重算全部历史。
- **DeepSeek 峰谷**：Flash / V4 Pro 使用指定的谷价，未指定的缓存写按未命中价计。周末（含调休后的周末）均为谷时；工作日 UTC 01:00–04:00、06:00–10:00（左闭右开）排除中国法定节假日后按双倍计费。日历库超出覆盖年份时无法判断的时段标记为待定价，更新 chinese-calendar 后重算即可。节省率 = 谷时节省金额 ÷ 全部峰谷事件按峰价计算的费用。
- **备份**：项目名、机器名与会话 ID 属于私有数据。请使用 SQLite 在线备份，或停服后复制整个 `runtime/` 目录。

## API

| 方法与路径 | 说明 |
|---|---|
| `GET /api/summary` | 全局汇总，可选 `tool`、`machine_id`、`model` |
| `GET /api/nodes` | 节点心跳与状态 |
| `GET /api/sessions` | 会话聚合，可选 `tool`、`machine_id`、`model`；带 `session_id` 时返回逐轮记录 |
| `GET /api/tools/{tool}/detail` | 单工具详情（今日 / 本周 / 本月 / 累计、实时额度、本订阅月），可选 `machine_id` |
| `GET /api/tools/{tool}/subscription` | 刷新日、档位历史、全部历史订阅月、横评行，以及 `granular`（5h 按天 / 周按周的序列、窗口明细与趋势）和 `rules`（估算与异常判定阈值）；反向代理白名单内的入口 |
| `POST /api/tools/{tool}/subscription` | `{"day": 15}` 修改刷新日；`{"plan": {...}}` 新增档位；`{"delete_plan": 3}` 删除档位；可组合提交 |
| `GET /api/tools/{tool}/history` | 与上面的 GET 相同，供直连调用 |
| `GET /api/subscriptions` · `POST /api/subscriptions` · `DELETE /api/subscriptions/{id}` | 档位记录的查询、新增和删除。`POST` 需要 `tool`、`plan_name`、`monthly_fee_usd`、`effective_from`，可选 `note` |
| `GET /api/compare/subscriptions` | 四个工具的订阅性价比横评 |
| `GET /api/pricing` · `POST /api/pricing` | 价表与本地覆盖 |
| `POST /api/recalculate` · `POST /api/refresh` | 重算历史费用；请求各节点刷新额度（5 分钟冷却）。均接受空 JSON 对象 |
| `GET /api/leaderboard` | 联机配置与某月榜单，可选 `month=YYYY-MM`、`sort=cost\|roi\|tokens`、`tool=all\|codex\|…`；返回名次、与第一名和与自己的差额 |
| `POST /api/leaderboard/config` | 修改昵称、模式（`host` / `client`）、房间地址与密钥、同步间隔、是否公开月费与回本倍数；`{"regenerate_token": true}` 重置房间密钥，`{"sync_now": true}` 立即同步，`{"remove_peer": "…"}` 房主移除成员 |
| `DELETE /api/leaderboard/entries/{peer_id}` | 房主移除成员（直连使用） |
| `GET /api/leaderboard/public` | **只读观看入口，只认请求头 `X-Room-Token`**，不需要 API_KEY。参数同 `GET /api/leaderboard`；只返回昵称、名次、月度美金与 Token、各工具美金与 Token、回本倍数和更新时间，不含成员标识、月费和任何配置。房间未开启返回 404，密钥错误返回 401，与同步入口分别限速 |
| `GET /board` | 只读榜单页面（与主界面同一份 `index.html`） |
| `POST /api/leaderboard/sync` | **联机入口，只认房间密钥**（`X-Room-Token` 或 `Authorization: Bearer <房间密钥>`），不接受也不需要 API_KEY。接收成员的月度汇总并返回同月份的整个房间榜单 |
| `POST /api/ingest` | 采集端上报（仅内网直连使用）。事件可带 `duration_ms`（非法值按空处理）；`durations` 列表只给已入库且耗时为空的轮次补值 |

`tool` 取值为 `codex`、`claude_code`、`deepseek_harness`、`antigravity`。启用鉴权时，除 `/api/leaderboard/sync` 与 `/api/leaderboard/public` 外的所有 API 请求都必须携带 Bearer 密钥。`/api/summary` 与 `/api/tools/{tool}/detail` 的 `speed` 字段是按模型的速率统计。

## 前端开发

```bash
cd frontend
npm ci
npm run dev      # 默认把 ./api 代理到 http://127.0.0.1:18765，可用 KEDU_HUB、KEDU_API_KEY 覆盖
npm run build    # 类型检查后覆盖 static/，重启 Hub 即生效
```

构建脚本会强制检查：输出目录只有 `index.html`、`main.js`、`style.css`；资源引用都是带内容哈希的相对路径；JS 中没有以根路径开头的接口地址。字体子集、品牌图标和网站图标全部内联，不会产生额外文件。图表为内联 SVG，没有图表库依赖。

## 测试

```bash
.venv/bin/python -m pip install -r requirements-test.txt
.venv/bin/python -m pytest -q
```

测试使用脱敏的临时文件和独立数据库，覆盖采集解析、上报去重、额度窗口、订阅月边界与夏令时、档位生效日期匹配、跨档位归一化、环比与疑似削减判定，以及前端构建产物契约。实际采集时请勿与常驻采集端并发运行 `collector.py --once`。

## 许可证与声明

本项目以 [MIT 许可证](LICENSE) 发布。打包进界面的第三方作品（Preact、Lucide、Inter 字体、品牌图标路径等）及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。OpenAI、Anthropic、DeepSeek、Google 等名称与标志归各自所有者所有，本项目与这些公司没有关联。
