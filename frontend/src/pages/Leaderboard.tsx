import { ChevronLeft, ChevronRight, EyeOff, Globe, Link2, RefreshCw, Settings2, ShieldCheck, Ticket, Trophy, Users } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useMemo, useState } from "preact/hooks";
import { PageHeader } from "../components/common";
import { BrandIcon } from "../components/icons";
import { toast } from "../components/toast";
import { accountPanel, hubBase } from "../components/UserMenu";
import { Ago, CloseButton, CopyButton, Drawer, Empty, ErrorState, Money, Seg, Skeleton, Spinner, Toggle, type SegOption } from "../components/ui";
import { api } from "../lib/api";
import { fmtCompact, fmtInt, fmtUsd } from "../lib/format";
import { invalidateAll, useApi } from "../lib/query";
import { CHART_ORDER, TOOLS, TOOL_META } from "../lib/tools";
import type { LbEntry, LbSort, LbTool, LeaderboardView, Tool } from "../lib/types";

/* ───────────── 口径 ───────────── */

export const SORT_OPTIONS: SegOption<LbSort>[] = [
  { value: "cost", label: "本月等效美金" },
  { value: "roi", label: "回本倍数" },
  { value: "tokens", label: "总 Token" },
];

export const TOOL_OPTIONS: SegOption<LbTool>[] = [
  { value: "all", label: "全部工具" },
  ...TOOLS.map((t) => ({ value: t as LbTool, label: TOOL_META[t].name, icon: <BrandIcon tool={t} size={13} /> })),
];

const PREF = "kedu:lb";

export function readPref(): { sort: LbSort; tool: LbTool } {
  try {
    const v = JSON.parse(localStorage.getItem(PREF) || "{}");
    return {
      sort: SORT_OPTIONS.some((o) => o.value === v.sort) ? v.sort : "cost",
      tool: TOOL_OPTIONS.some((o) => o.value === v.tool) ? v.tool : "all",
    };
  } catch {
    return { sort: "cost", tool: "all" };
  }
}

export function savePref(p: { sort: LbSort; tool: LbTool }) {
  try {
    localStorage.setItem(PREF, JSON.stringify(p));
  } catch {
    /* ignore */
  }
}

const fmtX = (v: number | null | undefined) => (v == null ? "—" : `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}x`);

export function fmtMetric(v: number | null | undefined, sort: LbSort): string {
  if (v == null) return "—";
  if (sort === "roi") return fmtX(v);
  if (sort === "tokens") return fmtCompact(v);
  return fmtUsd(v);
}

export function fmtGap(v: number, sort: LbSort): string {
  if (sort === "roi") return `${v >= 10 ? v.toFixed(1) : v.toFixed(2)}x`;
  if (sort === "tokens") return `${fmtCompact(v)} Token`;
  return fmtUsd(v);
}

export function monthLabel(m: string, long = false) {
  const [y, mo] = m.split("-");
  return long ? `${y} 年 ${Number(mo)} 月` : `${Number(mo)} 月`;
}

/**
 * 好友免登录观看链接：Hub 同级的 board 页。观看密钥放在 # 片段里，
 * 浏览器不会把片段发给服务器，因此不会出现在网关或 Hub 的访问日志中。
 */
export function boardLink(base: string, token: string) {
  const root = base.trim().replace(/[?#].*$/, "").replace(/index\.html$/, "");
  return `${root.endsWith("/") ? root : root + "/"}board#token=${encodeURIComponent(token)}`;
}

/* ───────────── 名次与结构条 ───────────── */

function RankBadge({ rank }: { rank: number | null }) {
  if (rank == null) return <span class="lb-rank lb-rank-none">—</span>;
  if (rank <= 3)
    return (
      <span class={`lb-rank lb-medal lb-medal-${rank}`} aria-label={`第 ${rank} 名`}>
        {rank}
      </span>
    );
  return <span class="lb-rank" aria-label={`第 ${rank} 名`}>{rank}</span>;
}

function usageOf(e: LbEntry, sort: LbSort) {
  return CHART_ORDER.filter((t) => e.by_tool[t]).map((t) => {
    const u = e.by_tool[t]!;
    return { tool: t, cost: u.cost_usd, tokens: u.tokens, v: sort === "tokens" ? u.tokens : u.cost_usd };
  });
}

function StackBar({ e, sort, tool, scale }: { e: LbEntry; sort: LbSort; tool: LbTool; scale: number }) {
  const [open, setOpen] = useState(false);
  const parts = usageOf(e, sort);
  const total = parts.reduce((a, p) => a + p.v, 0);
  const width = total > 0 ? Math.max(4, scale * 100) : 0;
  const unit = sort === "tokens" ? "Token" : "美金";
  return (
    <div
      class="relative"
      // 鼠标悬停显示；触屏点按切换；键盘聚焦（focus-visible）显示
      onPointerEnter={(ev) => ev.pointerType === "mouse" && setOpen(true)}
      onPointerLeave={(ev) => ev.pointerType === "mouse" && setOpen(false)}
      onPointerUp={(ev) => ev.pointerType !== "mouse" && setOpen((o) => !o)}
      onFocus={(ev) => (ev.currentTarget as HTMLElement).matches(":focus-visible") && setOpen(true)}
      onBlur={() => setOpen(false)}
      tabIndex={0}
      role="img"
      aria-label={`各工具${unit}占比：${parts.map((p) => `${TOOL_META[p.tool].name} ${total ? Math.round((p.v / total) * 100) : 0}%`).join("，") || "无用量"}`}
    >
      <div class="lb-track">
        <div class="lb-fill" style={{ width: `${width}%` }}>
          {parts.map((p) => (
            <span
              class="lb-seg"
              style={{
                flexGrow: p.v,
                background: TOOL_META[p.tool].color,
                opacity: tool !== "all" && tool !== p.tool ? 0.28 : 1,
              }}
            />
          ))}
        </div>
      </div>
      {open && parts.length > 0 && (
        <div class="chart-tip lb-tip" role="tooltip">
          <div class="mb-1.5 flex items-center justify-between gap-3 text-[12px] font-semibold">
            {e.display_name}
            <span class="font-normal text-ink-3">{sort === "tokens" ? "Token 结构" : "美金结构"}</span>
          </div>
          <div class="grid gap-1 text-[12px]">
            {parts.map((p) => (
              <div class={`flex items-center justify-between gap-3 ${tool !== "all" && tool !== p.tool ? "opacity-55" : ""}`}>
                <span class="inline-flex min-w-0 items-center gap-1.5">
                  <span class="h-2 w-2 flex-none rounded-[3px]" style={{ background: TOOL_META[p.tool].color }} />
                  <span class="truncate">{TOOL_META[p.tool].name}</span>
                </span>
                <span class="text-right tabular-nums">
                  <b class="font-semibold">{fmtUsd(p.cost)}</b>
                  <span class="ml-1.5 text-ink-3">{fmtCompact(p.tokens)}</span>
                  <span class="ml-1.5 inline-block w-9 text-ink-3">{total ? Math.round((p.v / total) * 100) : 0}%</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/* ───────────── 榜单行 ───────────── */

function GapLine({ e, list, sort }: { e: LbEntry; list: LbEntry[]; sort: LbSort }) {
  const items: ComponentChildren[] = [];
  if (e.rank === 1) {
    const second = list.find((x) => x.rank !== null && x.rank > 1);
    if (second?.value != null && e.value != null) items.push(<span>领先第二 {fmtGap(e.value - second.value, sort)}</span>);
    else if (list.length > 1) items.push(<span>与第二名持平</span>);
  } else if (e.gap_to_first != null) {
    items.push(<span>落后第一 {fmtGap(e.gap_to_first, sort)}</span>);
  }
  if (!e.is_me && e.gap_to_self != null && e.gap_to_self !== 0) {
    items.push(
      <span class={e.gap_to_self > 0 ? "text-ink-2" : ""}>
        {e.gap_to_self > 0 ? "比我多" : "比我少"} {fmtGap(Math.abs(e.gap_to_self), sort)}
      </span>,
    );
  }
  if (!items.length) return null;
  return <div class="flex flex-wrap justify-end gap-x-2 text-[11.5px] text-ink-3 max-md:justify-start">{items}</div>;
}

function RoiChip({ e }: { e: LbEntry }) {
  if (e.roi == null)
    return (
      <span class="chip !h-[22px] text-ink-4" title={e.is_me ? "你已关闭公开回本倍数，或本月没有包月工具" : "对方未公开回本倍数，或本月没有包月工具"}>
        未公开
      </span>
    );
  return (
    <span class={`chip !h-[22px] tabular-nums ${e.roi >= 1 ? "tone-good" : ""}`} title={e.monthly_fee_usd != null ? `月费 ${fmtUsd(e.monthly_fee_usd)}` : undefined}>
      回本 {fmtX(e.roi)}
    </span>
  );
}

export function Row({ e, list, sort, tool, scale }: { e: LbEntry; list: LbEntry[]; sort: LbSort; tool: LbTool; scale: number }) {
  return (
    <li class={`lb-row ${e.is_me ? "lb-self" : ""}`} data-rank={e.rank ?? undefined}>
      <div class="lb-c-rank">
        <RankBadge rank={e.rank} />
      </div>
      <div class="lb-c-name min-w-0">
        <div class="flex min-w-0 items-center gap-1.5">
          <span class="truncate text-[14px] font-semibold" title={e.display_name}>
            {e.display_name}
          </span>
          {e.is_me && <span class="chip lb-me !h-5 !px-1.5 !text-[11px]">我</span>}
        </div>
        <div class="mt-0.5 truncate text-[11.5px] text-ink-3">
          {fmtCompact(e.total_tokens)} Token · {e.last_active_at ? <>最后活跃 <Ago at={e.last_active_at} /></> : "本月暂无用量"}
        </div>
      </div>
      <div class="lb-c-bar">
        <StackBar e={e} sort={sort} tool={tool} scale={scale} />
      </div>
      <div class="lb-c-value text-right max-md:text-left">
        <div class="lb-value">
          {sort === "cost" && e.value != null ? <Money value={e.value} inline /> : <span>{fmtMetric(e.value, sort)}</span>}
        </div>
        <GapLine e={e} list={list} sort={sort} />
      </div>
      <div class="lb-c-roi text-right">
        <RoiChip e={e} />
      </div>
    </li>
  );
}

/* ───────────── 好友免登录观看链接（管理员） ───────────── */

function BoardLinkPanel({ v, onClose }: { v: LeaderboardView; onClose: () => void }) {
  const [busy, setBusy] = useState("");
  const b = v.board!;
  const link = b.token ? boardLink(hubBase(), b.token) : "";

  async function update(body: { enabled?: boolean; regenerate_token?: boolean }, done: string) {
    setBusy(Object.keys(body)[0]);
    try {
      await api("leaderboard/config", body);
      invalidateAll();
      toast.success(done);
    } catch (ex) {
      toast.error("操作失败", (ex as Error).message);
    } finally {
      setBusy("");
    }
  }

  return (
    <>
      <div class="flex items-start gap-3 border-b border-line px-5 py-4">
        <span class="mt-0.5 grid h-9 w-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-ink-2">
          <Globe size={17} />
        </span>
        <div class="min-w-0 flex-1">
          <div class="text-[15px] font-semibold tracking-tight">好友免登录观看</div>
          <div class="mt-0.5 text-[12px] leading-relaxed text-ink-3">没有账号的朋友也能通过链接只读查看站内排行榜。</div>
        </div>
        <CloseButton onClick={onClose} />
      </div>
      <div class="grid gap-4 px-5 py-4">
        <Toggle on={b.enabled} disabled={!!busy} onChange={(on) => void update({ enabled: on }, on ? "已开启观看链接" : "已关闭观看链接")}>
          开启观看链接
        </Toggle>
        {b.enabled && link ? (
          <div class="grid gap-2">
            <div class="truncate rounded-lg border border-line bg-surface-2 px-3 py-2.5 font-mono text-[12px] text-ink-2">{link.replace(/token=.*/, "token=••••••••")}</div>
            <div class="flex flex-wrap gap-2">
              <CopyButton text={link} label="复制观看链接" what="观看链接" preview={link.replace(/token=.*/, "token=…")} />
              <button type="button" class="btn btn-sm" disabled={!!busy} onClick={() => void update({ regenerate_token: true }, "已更换观看密钥，旧链接立即失效")}>
                {busy === "regenerate_token" ? <Spinner size={12} /> : <RefreshCw size={12} />} 更换密钥
              </button>
            </div>
          </div>
        ) : (
          <p class="m-0 text-[12.5px] text-ink-3">关闭时观看链接一律返回「未开启」。</p>
        )}
        <div class="flex items-start gap-2 rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-[12px] leading-relaxed text-ink-3">
          <ShieldCheck size={15} class="mt-0.5 flex-none text-good" />
          <span>观看页只显示与站内榜单相同的月度汇总（昵称、等效美金、Token、各工具占比、回本倍数与最后活跃时间），不含项目、会话、节点或任何明细；关闭上榜的成员不会出现。</span>
        </div>
      </div>
    </>
  );
}

/* ───────────── 页面 ───────────── */

export function MonthStepper({ months, value, onChange }: { months: string[]; value: string; onChange: (m: string) => void }) {
  const i = months.indexOf(value);
  const older = i >= 0 && i < months.length - 1 ? months[i + 1] : null;
  const newer = i > 0 ? months[i - 1] : null;
  return (
    <div class="seg" role="group" aria-label="月份">
      <button type="button" class="seg-item !px-2" aria-label="上个月" disabled={!older} onClick={() => older && onChange(older)}>
        <ChevronLeft size={15} />
      </button>
      <span class="min-w-[92px] px-1 text-center text-[12.5px] font-semibold tabular-nums">{monthLabel(value, true)}</span>
      <button type="button" class="seg-item !px-2" aria-label="下个月" disabled={!newer} onClick={() => newer && onChange(newer)}>
        <ChevronRight size={15} />
      </button>
    </div>
  );
}

export function BoardSkeleton() {
  return (
    <div class="card mt-3 p-4">
      {[0, 1, 2, 3].map(() => (
        <div class="flex items-center gap-3 border-b border-line py-3.5 last:border-0">
          <Skeleton class="h-8 w-8 rounded-full" />
          <Skeleton class="h-4 w-28" />
          <Skeleton class="h-2 flex-1" />
          <Skeleton class="h-6 w-24" />
        </div>
      ))}
    </div>
  );
}

function InviteCard({ admin }: { admin: boolean }) {
  return (
    <div class="lb-invite mt-3 flex flex-col items-start gap-3 rounded-xl border border-dashed border-line-2 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex items-start gap-3">
        <span class="grid h-10 w-10 flex-none place-items-center rounded-xl border border-line bg-surface text-ink-2">
          <Users size={18} />
        </span>
        <div>
          <div class="text-[13.5px] font-semibold">榜上还没有其他人</div>
          <div class="mt-0.5 text-[12.5px] leading-relaxed text-ink-3">
            {admin ? "生成邀请码发给好友，对方注册并接入采集端后会自动出现在榜单上。" : "请管理员给好友发邀请码，对方注册并接入采集端后会自动出现在榜单上。"}
          </div>
        </div>
      </div>
      {admin && (
        <button type="button" class="btn btn-primary btn-sm flex-none" onClick={() => (accountPanel.value = "admin")}>
          <Ticket size={13} /> 邀请好友
        </button>
      )}
    </div>
  );
}

export function Leaderboard() {
  const [pref, setPref] = useState(readPref);
  const [month, setMonth] = useState<string | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const params = new URLSearchParams({ sort: pref.sort, tool: pref.tool });
  if (month) params.set("month", month);
  const q = useApi<LeaderboardView>(`leaderboard?${params}`, { refreshMs: 60_000 });
  const v = q.data;
  const change = (p: Partial<typeof pref>) => {
    const next = { ...pref, ...p };
    setPref(next);
    savePref(next);
  };

  const list = v?.entries ?? [];
  const metricVals = list.map((e) => e.value ?? 0);
  const top = Math.max(0, ...metricVals);
  const proportional = pref.sort !== "roi" && pref.tool === "all";
  const me = list.find((e) => e.is_me);
  const metricLabel = SORT_OPTIONS.find((o) => o.value === pref.sort)!.label;
  const shownMonth = v?.month ?? month ?? "";
  const admin = !!v?.board;

  const summary = useMemo(() => {
    if (!v) return null;
    return { ranked: v.entries.length, me };
  }, [v, me]);

  return (
    <>
      <PageHeader
        title="排行榜"
        eyebrow={
          <>
            <Trophy size={13} /> 站内用量 PK
          </>
        }
        meta={
          v ? (
            <span class="inline-flex items-center gap-1.5">
              <span class={`h-1.5 w-1.5 rounded-full ${v.me.listed ? "bg-good" : "bg-ink-4"}`} />
              {monthLabel(shownMonth)} {v.members} 人上榜 · {v.me.listed ? "我已上榜" : "我未上榜"}
            </span>
          ) : (
            <Skeleton class="h-4 w-40" />
          )
        }
        actions={
          <>
            <button type="button" class="btn" onClick={() => (accountPanel.value = "settings")}>
              <Settings2 size={14} />
              上榜设置
            </button>
            {admin && (
              <button type="button" class="btn" onClick={() => setLinkOpen(true)}>
                <Link2 size={14} />
                好友观看链接
                {v?.board?.enabled && <span class="h-1.5 w-1.5 rounded-full bg-good" />}
              </button>
            )}
          </>
        }
      />

      <div class="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
        <div class="flex flex-wrap items-center gap-2">
          {v ? <MonthStepper months={v.months} value={shownMonth} onChange={(m) => setMonth(m === v.current_month ? null : m)} /> : <Skeleton class="h-9 w-40" />}
          <Seg<LbSort> label="排序指标" value={pref.sort} onChange={(s) => change({ sort: s })} options={SORT_OPTIONS} />
        </div>
        <div class="-mx-4 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0 lg:pb-0">
          <Seg<LbTool> label="工具范围" value={pref.tool} onChange={(t) => change({ tool: t })} options={TOOL_OPTIONS} />
        </div>
      </div>

      {v && !v.me.listed && (
        <div class="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface-2 px-4 py-2.5 text-[12.5px] text-ink-2">
          <span class="inline-flex items-center gap-2">
            <EyeOff size={14} class="text-ink-3" />
            你已设置为不在排行榜中显示：其他人看不到你，你仍然可以查看榜单。
          </span>
          <button type="button" class="btn btn-sm" onClick={() => (accountPanel.value = "settings")}>
            修改
          </button>
        </div>
      )}

      {!v && q.error ? (
        <div class="card mt-3">
          <ErrorState error={q.error} onRetry={() => void q.reload()} />
        </div>
      ) : !v ? (
        <BoardSkeleton />
      ) : (
        <div class={`transition-opacity duration-200 ${q.stale ? "opacity-55" : ""}`}>
          <div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div class="card p-3.5">
              <div class="text-[11.5px] text-ink-3">我的名次</div>
              <div class="mt-0.5 text-[20px] font-semibold tracking-tight tabular-nums">
                {summary?.me?.rank ? (
                  <>
                    #{summary.me.rank}
                    <span class="ml-1 text-[12px] font-normal text-ink-3">/ {summary.ranked}</span>
                  </>
                ) : (
                  <span class="text-ink-3">—</span>
                )}
              </div>
            </div>
            <div class="card p-3.5">
              <div class="truncate text-[11.5px] text-ink-3">我的{metricLabel}</div>
              <div class="mt-0.5 truncate text-[20px] font-semibold tracking-tight tabular-nums">{fmtMetric(me?.value, pref.sort)}</div>
            </div>
            <div class="card p-3.5">
              <div class="text-[11.5px] text-ink-3">距第一名</div>
              <div class="mt-0.5 truncate text-[20px] font-semibold tracking-tight tabular-nums">
                {me?.rank === 1 ? <span class="text-good">领跑中</span> : me?.gap_to_first != null ? fmtGap(me.gap_to_first, pref.sort) : "—"}
              </div>
            </div>
            <div class="card p-3.5">
              <div class="text-[11.5px] text-ink-3">{monthLabel(shownMonth)}上榜</div>
              <div class="mt-0.5 text-[20px] font-semibold tracking-tight tabular-nums">
                {fmtInt(v.members)}
                <span class="ml-1 text-[12px] font-normal text-ink-3">人</span>
              </div>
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
                  <Row key={e.key} e={e} list={list} sort={pref.sort} tool={pref.tool} scale={proportional && top > 0 ? (e.value ?? 0) / top : 1} />
                ))}
              </ol>
            ) : (
              <Empty
                compact
                icon={<Trophy size={20} strokeWidth={1.7} />}
                title={pref.tool === "all" ? `${monthLabel(shownMonth)}还没有数据` : `${monthLabel(shownMonth)}没有人用过 ${TOOL_META[pref.tool as Tool].name}`}
                desc={pref.tool === "all" ? "成员接入采集端、有用量后会自动出现在榜单上。" : "换个工具或切回「全部工具」看看。"}
              />
            )}
            {v.unranked.length > 0 && (
              <div class="border-t border-line px-4 py-2.5 text-[12px] text-ink-3">
                未参与回本排名：{v.unranked.map((e) => e.display_name).join("、")}（未公开回本倍数，或本月没有包月工具）
              </div>
            )}
          </div>

          {v.members <= 1 && <InviteCard admin={admin} />}

          <p class="m-0 mt-3 text-[11.5px] leading-relaxed text-ink-3">
            按自然月（{v.timezone}）统计，汇总本站所有开启上榜的成员。等效美金为 API 等价费用；回本倍数 = 包月工具的等效美金 ÷ 这些工具当月的月费合计，按量计费的工具不计入。榜单不含项目、会话、节点等任何明细。
          </p>
        </div>
      )}

      {admin && (
        <Drawer open={linkOpen} onClose={() => setLinkOpen(false)} label="好友免登录观看" width={480}>
          {v?.board && <BoardLinkPanel v={v} onClose={() => setLinkOpen(false)} />}
        </Drawer>
      )}
    </>
  );
}
