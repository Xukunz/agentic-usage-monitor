import { Eye, KeyRound, LogOut, RefreshCw, ShieldCheck, Trophy, Users } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { PageHeader } from "../components/common";
import { ThemeToggle } from "../components/Header";
import { LogoMark } from "../components/icons";
import { Empty, Seg, Skeleton, Spinner } from "../components/ui";
import { fmtInt } from "../lib/format";
import { clockOffset, startClock } from "../lib/store";
import { TOOL_META } from "../lib/tools";
import type { LbEntry, LbSort, LbTool, PublicBoard, PublicLbEntry, Tool } from "../lib/types";
import { BoardSkeleton, fmtMetric, MonthStepper, monthLabel, readPref, Row, savePref, SORT_OPTIONS, TOOL_OPTIONS } from "./Leaderboard";

/**
 * 好友免登录观看的只读排行榜（…/board#token=房间密钥）。
 * 密钥只从 # 片段读取（浏览器不会把片段发给服务器，网关与 Hub 的访问日志里都不会出现），
 * 读取后立即从地址栏移除，只保存在当前标签页的 sessionStorage 中。
 * 这里没有导航、节点状态、联机设置等任何管理入口，也不会请求除 leaderboard/public 以外的接口。
 */

export const BOARD_MODE = /\/board\/?$/.test(location.pathname);

const TOKEN_KEY = "kedu:board-token";
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

function storeToken(token: string) {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* 隐私模式：只保存在内存里 */
  }
}

/** 取出并清理 #token=…；没有时回退到本标签页已保存的密钥 */
function takeToken(): string {
  const hash = new URLSearchParams(location.hash.replace(/^#\/?/, ""));
  const fromHash = (hash.get("token") || "").trim();
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  if (TOKEN_RE.test(fromHash)) {
    storeToken(fromHash);
    return fromHash;
  }
  try {
    const saved = sessionStorage.getItem(TOKEN_KEY) || "";
    return TOKEN_RE.test(saved) ? saved : "";
  } catch {
    return "";
  }
}

class BoardError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function fetchBoard(token: string, query: string): Promise<PublicBoard> {
  let res: Response;
  try {
    res = await fetch("./api/leaderboard/public?" + query, {
      headers: { "X-Room-Token": token },
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
      referrerPolicy: "no-referrer",
    });
  } catch {
    throw new BoardError("网络连接失败，请稍后重试", 0);
  }
  if (res.type === "opaqueredirect") throw new BoardError("访问被网关拦截，请让房主确认观看链接是否正确", 302);
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* 非 JSON 响应按状态码提示 */
  }
  if (!res.ok) {
    const detail = (data as { detail?: unknown } | null)?.detail;
    const msg =
      res.status === 401
        ? "房间密钥不正确，或房主已重置密钥"
        : res.status === 404
          ? "房主暂未开启联机房间"
          : res.status === 429
            ? "刷新过于频繁，请稍后再试"
            : typeof detail === "string"
              ? detail
              : `请求失败（HTTP ${res.status}）`;
    throw new BoardError(msg, res.status);
  }
  const board = data as PublicBoard;
  const t = Date.parse(board.server_time);
  if (Number.isFinite(t)) clockOffset.value = t - Date.now();
  return board;
}

/** 访客条目映射到排行榜行的形状：访客没有「我」，也看不到月费与成员标识 */
const toRow = (e: PublicLbEntry): LbEntry => ({
  ...e,
  peer_id: e.key,
  is_self: false,
  monthly_fee_usd: null,
  gap_to_self: null,
});

/* ───────────── 输入密钥 ───────────── */

function TokenGate({ error, onSubmit }: { error: string; onSubmit: (token: string) => void }) {
  const [value, setValue] = useState("");
  const valid = TOKEN_RE.test(value.trim());
  return (
    <div class="mx-auto mt-10 max-w-[440px] sm:mt-16">
      <form
        class="card p-5 sm:p-6"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onSubmit(value.trim());
        }}
      >
        <div class="flex items-center gap-3">
          <span class="grid h-10 w-10 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-ink-2">
            <Trophy size={18} />
          </span>
          <div>
            <h1 class="m-0 text-[17px] font-semibold tracking-tight">输入房间密钥查看排行榜</h1>
            <div class="mt-0.5 text-[12.5px] text-ink-3">房主分享的观看链接会自动带上密钥</div>
          </div>
        </div>
        <label class="mt-5 grid gap-1 text-[11.5px] text-ink-3">
          房间密钥
          <input
            class="field h-10 font-mono text-[13px]"
            type="password"
            autoComplete="off"
            spellcheck={false}
            value={value}
            placeholder="好友提供的房间密钥"
            onInput={(e) => setValue((e.target as HTMLInputElement).value)}
          />
        </label>
        {error && <div class="mt-2 text-[12px] text-bad">{error}</div>}
        <button type="submit" class="btn btn-primary mt-4 w-full" disabled={!valid}>
          <Eye size={14} /> 查看排行榜
        </button>
        <div class="mt-4 flex items-start gap-2 rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-[12px] leading-relaxed text-ink-3">
          <ShieldCheck size={15} class="mt-0.5 flex-none text-good" />
          <span>只读查看：只显示房间成员的月度汇总（昵称、等效美金、Token 与各工具占比），不含任何明细。密钥只保存在当前标签页。</span>
        </div>
      </form>
    </div>
  );
}

/* ───────────── 只读榜单 ───────────── */

function Stat({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <div class="card min-w-0 p-3.5">
      <div class="truncate text-[11.5px] text-ink-3">{label}</div>
      <div class="mt-0.5 truncate text-[20px] font-semibold tracking-tight tabular-nums">{children}</div>
    </div>
  );
}

function ReadOnlyBoard({ token, onBadToken }: { token: string; onBadToken: (msg: string) => void }) {
  const [pref, setPref] = useState(readPref);
  const [month, setMonth] = useState<string | null>(null);
  const [data, setData] = useState<PublicBoard | null>(null);
  const [error, setError] = useState<BoardError | null>(null);
  const [busy, setBusy] = useState(false);
  const params = new URLSearchParams({ sort: pref.sort, tool: pref.tool });
  if (month) params.set("month", month);
  const query = params.toString();
  const seq = useRef(0);

  const load = async () => {
    const id = ++seq.current;
    setBusy(true);
    try {
      const d = await fetchBoard(token, query);
      if (id !== seq.current) return;
      setData(d);
      setError(null);
    } catch (ex) {
      if (id !== seq.current) return;
      const err = ex as BoardError;
      if (err.status === 401) return onBadToken(err.message);
      setError(err);
      if (err.status === 404) setData(null);
    } finally {
      if (id === seq.current) setBusy(false);
    }
  };

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 60_000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, query]);

  const change = (p: Partial<typeof pref>) => {
    const next = { ...pref, ...p };
    setPref(next);
    savePref(next);
  };

  const list = (data?.entries ?? []).map(toRow);
  const top = Math.max(0, ...list.map((e) => e.value ?? 0));
  const proportional = pref.sort !== "roi" && pref.tool === "all";
  const metricLabel = SORT_OPTIONS.find((o) => o.value === pref.sort)!.label;
  const shownMonth = data?.month ?? month ?? "";
  const leader = list.find((e) => e.rank === 1);
  // 切换月份 / 口径时，新数据到达前先淡化旧榜单
  const stale = !!data && (data.month !== (month ?? data.current_month) || data.sort !== pref.sort || data.tool !== pref.tool);
  const sum = list.reduce((a, e) => a + (e.value ?? 0), 0);

  return (
    <>
      <PageHeader
        title="联机排行榜"
        eyebrow={
          <>
            <Eye size={13} /> 好友观看 · 只读
          </>
        }
        meta={
          data ? (
            <span class="inline-flex items-center gap-1.5">
              <span class="h-1.5 w-1.5 rounded-full bg-good" />
              房主 {data.host} · {monthLabel(shownMonth)} {data.members} 人
            </span>
          ) : error ? (
            <span class="text-bad">{error.message}</span>
          ) : (
            <Skeleton class="h-4 w-40" />
          )
        }
        actions={
          <button type="button" class="btn" disabled={busy} onClick={() => void load()}>
            {busy ? <Spinner size={14} /> : <RefreshCw size={14} />}
            刷新
          </button>
        }
      />

      <div class="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
        <div class="flex flex-wrap items-center gap-2">
          {data ? <MonthStepper months={data.months} value={shownMonth} onChange={(m) => setMonth(m === data.current_month ? null : m)} /> : <Skeleton class="h-9 w-40" />}
          <Seg<LbSort> label="排序指标" value={pref.sort} onChange={(s) => change({ sort: s })} options={SORT_OPTIONS} />
        </div>
        <div class="-mx-4 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0 lg:pb-0">
          <Seg<LbTool> label="工具范围" value={pref.tool} onChange={(t) => change({ tool: t })} options={TOOL_OPTIONS} />
        </div>
      </div>

      {!data && error ? (
        <div class="card mt-3">
          <Empty
            icon={<Users size={20} strokeWidth={1.7} />}
            title={error.message}
            desc={error.status === 404 ? "房主开启联机房间后，刷新这个页面即可看到榜单。" : "稍后点击右上角「刷新」重试。"}
          />
        </div>
      ) : !data ? (
        <BoardSkeleton />
      ) : (
        <div class={`transition-opacity duration-200 ${stale ? "opacity-55" : ""}`}>
          <div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Stat label="榜首">
              {leader ? (
                <>
                  {leader.display_name}
                  <span class="ml-1.5 text-[12px] font-normal text-ink-3">{fmtMetric(leader.value, pref.sort)}</span>
                </>
              ) : (
                <span class="text-ink-3">—</span>
              )}
            </Stat>
            <Stat label={`${monthLabel(shownMonth)}成员`}>
              {fmtInt(data.members)}
              <span class="ml-1 text-[12px] font-normal text-ink-3">人</span>
            </Stat>
            <div class="col-span-2 sm:col-span-1">
              <Stat label={pref.sort === "roi" ? "参与回本排名" : pref.sort === "tokens" ? "房间合计 Token" : "房间合计等效美金"}>
                {pref.sort === "roi" ? (
                  <>
                    {fmtInt(list.length)}
                    <span class="ml-1 text-[12px] font-normal text-ink-3">人</span>
                  </>
                ) : (
                  fmtMetric(sum, pref.sort)
                )}
              </Stat>
            </div>
          </div>

          <div class="card lb-board mt-3">
            <div class="lb-head">
              <span>名次</span>
              <span>成员</span>
              <span>{pref.sort === "tokens" ? "Token 结构" : "消耗结构"}</span>
              <span class="text-right">
                {pref.tool === "all" || pref.sort === "roi" ? metricLabel : `${TOOL_META[pref.tool as Tool].name} · ${pref.sort === "tokens" ? "Token" : "美金"}`}
              </span>
              <span class="text-right">回本</span>
            </div>
            {list.length ? (
              <ol class="m-0 list-none p-0">
                {list.map((e) => (
                  <Row key={e.peer_id} e={e} list={list} sort={pref.sort} tool={pref.tool} scale={proportional && top > 0 ? (e.value ?? 0) / top : 1} />
                ))}
              </ol>
            ) : (
              <Empty
                compact
                icon={<Trophy size={20} strokeWidth={1.7} />}
                title={pref.tool === "all" ? "这个月还没有数据" : `${monthLabel(shownMonth)}没有人用过 ${TOOL_META[pref.tool as Tool].name}`}
                desc={pref.tool === "all" ? "成员有用量并同步后会自动出现在榜单上。" : "换个工具或切回「全部工具」看看。"}
              />
            )}
            {data.unranked.length > 0 && (
              <div class="border-t border-line px-4 py-2.5 text-[12px] text-ink-3">
                未参与排名：{data.unranked.map((e) => e.display_name).join("、")}（未公开月费，或本月没有包月工具）
              </div>
            )}
          </div>

          <p class="m-0 mt-3 text-[11.5px] leading-relaxed text-ink-3">
            按房主所在时区的自然月统计，每分钟自动刷新。等效美金为 API 等价费用；回本倍数 = 包月工具的等效美金 ÷ 这些工具当月的月费合计，按量计费的工具不计入。成员数据为其最近一次同步的结果。
          </p>
        </div>
      )}
    </>
  );
}

/* ───────────── 页面框架 ───────────── */

export function BoardApp() {
  const [token, setToken] = useState(takeToken);
  const [gateError, setGateError] = useState("");

  useEffect(() => {
    startClock();
    document.title = "刻度 · 联机排行榜（只读）";
    // 在同一标签页打开另一条观看链接时只有 # 片段变化，页面不会重新加载
    const onHash = () => {
      if (!/token=/.test(location.hash)) return;
      const t = takeToken();
      if (t) {
        setGateError("");
        setToken(t);
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const use = (t: string) => {
    storeToken(t);
    setGateError("");
    setToken(t);
  };
  const forget = (msg = "") => {
    storeToken("");
    setGateError(msg);
    setToken("");
  };

  return (
    <>
      <div class="backdrop" aria-hidden="true" />
      <header class="glass sticky top-0 z-50 border-b border-line">
        <div class="mx-auto flex h-14 max-w-[1180px] items-center gap-3 px-4 sm:px-6 lg:px-8">
          <span class="flex flex-none items-center gap-2.5">
            <LogoMark size={28} />
            <span class="flex flex-col leading-none">
              <span class="text-[15px] font-semibold tracking-tight">刻度</span>
              <span class="mt-[3px] hidden text-[10.5px] font-medium tracking-wide text-ink-3 sm:block">联机排行榜</span>
            </span>
          </span>
          <span class="chip !h-6 text-ink-3">
            <Eye size={12} /> 只读
          </span>
          <div class="ml-auto flex items-center gap-1.5">
            {token && (
              <button type="button" class="btn btn-ghost btn-icon" aria-label="更换房间密钥" title="更换房间密钥" onClick={() => forget()}>
                <LogOut size={16} />
              </button>
            )}
            <ThemeToggle />
          </div>
        </div>
      </header>
      <main class="mx-auto max-w-[1180px] px-4 pb-14 sm:px-6 lg:px-8">
        {token ? <ReadOnlyBoard key={token} token={token} onBadToken={(msg) => forget(msg)} /> : <TokenGate error={gateError} onSubmit={use} />}
        <footer class="mt-12 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-5 text-[12px] text-ink-3">
          <span class="inline-flex items-center gap-1.5">
            <KeyRound size={12} /> 刻度 · 好友只读观看
          </span>
          <span>只显示房间成员的月度汇总，不含项目、会话或任何明细。</span>
        </footer>
      </main>
    </>
  );
}
