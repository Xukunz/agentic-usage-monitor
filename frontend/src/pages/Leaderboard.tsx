import {
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Link2,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Trophy,
  UserMinus,
  Users,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useMemo, useState } from "preact/hooks";
import { PageHeader } from "../components/common";
import { BrandIcon } from "../components/icons";
import { toast } from "../components/toast";
import { Ago, CloseButton, CopyButton, Drawer, Empty, ErrorState, Money, Seg, Skeleton, Spinner, copyText, type SegOption } from "../components/ui";
import { api } from "../lib/api";
import { fmtCompact, fmtInt, fmtUsd } from "../lib/format";
import { invalidateAll, useApi } from "../lib/query";
import { CHART_ORDER, TOOLS, TOOL_META } from "../lib/tools";
import type { LbConfig, LbEntry, LbMode, LbSort, LbTool, LeaderboardView, Tool } from "../lib/types";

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

/** 邀请地址：当前页面所在的 Hub 根路径（直连为内网地址，经网关为公网子路径） */
function pageBase() {
  return location.origin + location.pathname.replace(/index\.html$/, "");
}

const INVITE_KEY = "kedu:lb-invite-url";

function readInviteUrl() {
  try {
    return localStorage.getItem(INVITE_KEY) || pageBase();
  } catch {
    return pageBase();
  }
}

/**
 * 好友免登录观看链接：房间地址同级的 board 页。房间密钥放在 # 片段里，
 * 浏览器不会把片段发给服务器，因此不会出现在网关或 Hub 的访问日志中。
 */
export function boardLink(base: string, token: string) {
  const root = base.trim().replace(/[?#].*$/, "").replace(/index\.html$/, "");
  return `${root.endsWith("/") ? root : root + "/"}board#token=${encodeURIComponent(token)}`;
}

function inviteText(url: string, token: string) {
  return [
    "「刻度」联机排行榜邀请",
    `房间地址：${url}`,
    `房间密钥：${token}`,
    "加入方式：打开你的「刻度」→ 排行榜 → 联机设置 → 加入好友房间，填入以上两项并保存。",
  ].join("\n");
}

/** 从好友发来的邀请文字里取出地址与密钥 */
function parseInvite(text: string): { url?: string; token?: string } {
  const url = text.match(/https?:\/\/[^\s"'<>，。]+/)?.[0];
  const token = text.match(/密钥[：:]\s*([A-Za-z0-9_-]{16,128})/)?.[1];
  return { url, token };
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
  if (!e.is_self && e.gap_to_self != null && e.gap_to_self !== 0) {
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
      <span class="chip !h-[22px] text-ink-4" title="对方未公开月费，或本月没有包月工具">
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
    <li class={`lb-row ${e.is_self ? "lb-self" : ""}`} data-rank={e.rank ?? undefined}>
      <div class="lb-c-rank">
        <RankBadge rank={e.rank} />
      </div>
      <div class="lb-c-name min-w-0">
        <div class="flex min-w-0 items-center gap-1.5">
          <span class="truncate text-[14px] font-semibold" title={e.display_name}>
            {e.display_name}
          </span>
          {e.is_self && <span class="chip lb-me !h-5 !px-1.5 !text-[11px]">我</span>}
          {e.is_host && <span class="chip !h-5 !px-1.5 !text-[11px]">房主</span>}
        </div>
        <div class="mt-0.5 truncate text-[11.5px] text-ink-3">
          {fmtCompact(e.total_tokens)} Token · {e.is_self ? "本机实时" : e.is_host ? "实时汇总" : <>同步于 <Ago at={e.updated_at} /></>}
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

/* ───────────── 联机状态 ───────────── */

function RoomStatus({ v }: { v: LeaderboardView }) {
  const c = v.config;
  if (!c.enabled)
    return (
      <span class="inline-flex items-center gap-1.5">
        <span class="h-1.5 w-1.5 rounded-full bg-ink-4" />
        未开启联机 · 仅显示本机数据
      </span>
    );
  if (c.mode === "host")
    return (
      <span class="inline-flex items-center gap-1.5">
        <span class="h-1.5 w-1.5 rounded-full bg-good" />
        房主 · 本月 {v.members} 人
      </span>
    );
  return (
    <span class="inline-flex flex-wrap items-center gap-x-1.5">
      <span class={`h-1.5 w-1.5 rounded-full ${c.last_sync_ok === false ? "bg-bad" : "bg-good"}`} />
      已加入好友房间
      {c.last_sync_at && (
        <span class={c.last_sync_ok === false ? "text-bad" : ""}>
          · {c.last_sync_ok === false ? `同步失败：${c.last_sync_error}` : <>同步于 <Ago at={c.last_sync_at} /></>}
        </span>
      )}
    </span>
  );
}

/* ───────────── 联机设置 ───────────── */

type Draft = {
  enabled: boolean;
  mode: LbMode;
  display_name: string;
  remote_hub_url: string;
  room_token: string;
  share_roi: boolean;
  sync_interval_sec: number;
};

function draftOf(c: LbConfig): Draft {
  return {
    enabled: c.enabled,
    mode: c.mode,
    display_name: c.display_name,
    remote_hub_url: c.remote_hub_url,
    room_token: c.mode === "client" ? c.room_token : "",
    share_roi: c.share_roi,
    sync_interval_sec: c.sync_interval_sec,
  };
}

function Toggle({ on, onChange, children }: { on: boolean; onChange: (v: boolean) => void; children: ComponentChildren }) {
  return (
    <button type="button" role="switch" aria-checked={on} class="switch-chip" onClick={() => onChange(!on)}>
      <span class="switch-track" aria-hidden="true">
        <span class="switch-knob" />
      </span>
      {children}
    </button>
  );
}

function Field({ label, hint, children }: { label: string; hint?: ComponentChildren; children: ComponentChildren }) {
  return (
    <label class="grid gap-1 text-[11.5px] text-ink-3">
      {label}
      {children}
      {hint && <span class="leading-relaxed text-ink-4">{hint}</span>}
    </label>
  );
}

const INTERVALS: SegOption<string>[] = [
  { value: "300", label: "5 分钟" },
  { value: "900", label: "15 分钟" },
  { value: "3600", label: "1 小时" },
];

function SettingsBody({ v, onClose }: { v: LeaderboardView; onClose: () => void }) {
  const c = v.config;
  const [d, setD] = useState<Draft>(() => draftOf(c));
  const [busy, setBusy] = useState<"" | "save" | "reset" | string>("");
  const [reveal, setReveal] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmPeer, setConfirmPeer] = useState("");
  const [inviteUrl, setInviteUrl] = useState(readInviteUrl);
  const set = <K extends keyof Draft>(k: K, val: Draft[K]) => setD((x) => ({ ...x, [k]: val }));
  const members = [...v.entries, ...v.unranked].filter((e) => !e.is_self);
  const hostToken = c.mode === "host" ? c.room_token : "";

  async function post(body: Record<string, unknown>, what: string) {
    setBusy(what);
    try {
      const r = await api<LeaderboardView>("leaderboard/config", body);
      invalidateAll();
      return r;
    } catch (ex) {
      toast.error("保存失败", (ex as Error).message);
      return null;
    } finally {
      setBusy("");
    }
  }

  async function save() {
    const body: Record<string, unknown> = {
      enabled: d.enabled,
      mode: d.mode,
      display_name: d.display_name.trim() || c.display_name,
      share_roi: d.share_roi,
      sync_interval_sec: d.sync_interval_sec,
    };
    if (d.mode === "client") {
      body.remote_hub_url = d.remote_hub_url.trim();
      if (d.room_token.trim()) body.room_token = d.room_token.trim();
      body.sync_now = d.enabled;
    }
    const r = await post(body, "save");
    if (!r) return;
    if (r.sync && !r.sync.ok) {
      toast.error("已保存，但连接房间失败", r.sync.error ?? "未知错误");
      return;
    }
    if (d.mode === "client" && d.enabled) toast.success("已加入好友房间", `连接正常，房间内 ${r.members} 人`);
    else if (d.mode === "host" && d.enabled) toast.success("房间已开启", "复制邀请信息发给好友即可开始本月 PK");
    else toast.success("联机设置已保存", d.enabled ? undefined : "联机已关闭，榜单只显示本机数据");
    onClose();
  }

  const dirty = JSON.stringify(d) !== JSON.stringify(draftOf(c));
  const tokenShown = hostToken ? (reveal ? hostToken : `${"•".repeat(12)}${hostToken.slice(-4)}`) : "";

  return (
    <>
      <div class="flex items-start gap-3 border-b border-line px-5 py-4">
        <span class="grid h-10 w-10 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-ink-2">
          <Users size={18} />
        </span>
        <div class="min-w-0 flex-1">
          <div class="text-[12px] text-ink-3">联机排行榜</div>
          <h2 class="m-0 mt-0.5 text-[17px] font-semibold tracking-tight">联机设置</h2>
        </div>
        <CloseButton onClick={onClose} />
      </div>

      <div class="flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-6">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <Toggle on={d.enabled} onChange={(x) => set("enabled", x)}>
            开启联机
          </Toggle>
          <Seg<LbMode>
            label="联机模式"
            value={d.mode}
            onChange={(m) => set("mode", m)}
            options={[
              { value: "host", label: "作为房主" },
              { value: "client", label: "加入好友房间" },
            ]}
          />
        </div>

        <div class="mt-4 grid gap-3">
          <Field label="我的显示昵称" hint="最多 24 个字，会出现在好友的榜单上。">
            <input class="field h-9" value={d.display_name} maxLength={24} placeholder={c.display_name} onInput={(e) => set("display_name", (e.target as HTMLInputElement).value)} />
          </Field>
        </div>

        {d.mode === "host" ? (
          <section class="mt-5 rounded-xl border border-line p-3.5">
            <div class="flex items-center gap-1.5 text-[12.5px] font-semibold text-ink-2">
              <KeyRound size={14} /> 我的房间
            </div>
            {c.mode === "host" && hostToken ? (
              <>
                <div class="mt-2.5 flex items-center gap-2 rounded-lg border border-line bg-surface-2 py-1.5 pr-1.5 pl-3">
                  <code class="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-2">{tokenShown}</code>
                  <button type="button" class="btn btn-ghost btn-icon btn-sm" aria-label={reveal ? "隐藏密钥" : "显示密钥"} onClick={() => setReveal((x) => !x)}>
                    {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                  <CopyButton text={hostToken} what="房间密钥" preview={tokenShown} />
                </div>
                <div class="mt-3 grid gap-3">
                  <Field label="邀请地址" hint="好友的 Hub 要能访问这个地址；不在同一内网时请填写公网地址。">
                    <input
                      class="field h-9"
                      value={inviteUrl}
                      onInput={(e) => {
                        const x = (e.target as HTMLInputElement).value;
                        setInviteUrl(x);
                        try {
                          localStorage.setItem(INVITE_KEY, x);
                        } catch {
                          /* ignore */
                        }
                      }}
                    />
                  </Field>
                </div>
                <div class="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    onClick={async () => {
                      const ok = await copyText(inviteText(inviteUrl.trim(), hostToken));
                      if (ok) toast.success("已复制邀请信息", "发给好友，对方在「加入好友房间」里粘贴即可");
                      else toast.error("复制失败", "浏览器拒绝访问剪贴板");
                    }}
                  >
                    <Link2 size={13} /> 复制邀请信息
                  </button>
                  {confirmReset ? (
                    <>
                      <button
                        type="button"
                        class="btn btn-sm text-bad"
                        disabled={busy === "reset"}
                        onClick={async () => {
                          const r = await post({ regenerate_token: true }, "reset");
                          setConfirmReset(false);
                          if (r) toast.success("已重置房间密钥", "旧密钥立即失效，请把新的邀请信息发给好友");
                        }}
                      >
                        {busy === "reset" ? <Spinner size={12} /> : null} 确认重置
                      </button>
                      <button type="button" class="btn btn-ghost btn-sm" onClick={() => setConfirmReset(false)}>
                        取消
                      </button>
                    </>
                  ) : (
                    <button type="button" class="btn btn-sm" onClick={() => setConfirmReset(true)}>
                      <RefreshCw size={13} /> 重置密钥
                    </button>
                  )}
                </div>
                <div class="mt-4 border-t border-line pt-3">
                  <div class="flex items-center gap-1.5 text-[12px] font-medium text-ink-2">
                    <Globe size={13} /> 好友免登录观看链接
                  </div>
                  <div class="mt-2 flex items-center gap-2 rounded-lg border border-line bg-surface-2 py-1.5 pr-1.5 pl-3">
                    <code class="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-2" title="链接末尾 #token= 之后即房间密钥">
                      {boardLink(inviteUrl, "") + tokenShown}
                    </code>
                    <CopyButton text={boardLink(inviteUrl, hostToken)} what="好友免登录观看链接" preview={boardLink(inviteUrl, "") + tokenShown} />
                  </div>
                  <p class="m-0 mt-1.5 text-[11.5px] leading-relaxed text-ink-4">
                    好友打开即可只读查看本房间的月度榜单，无需登录、无需安装刻度。链接里含房间密钥（持有者也能以成员身份加入房间），请只发给信任的人；重置密钥后旧链接立即失效。
                  </p>
                </div>
              </>
            ) : (
              <p class="m-0 mt-2 text-[12px] leading-relaxed text-ink-3">保存后自动生成房间密钥，再把「房间地址 + 密钥」发给好友。房间密钥只用于联机同步，与 Hub 的访问密钥互不通用。</p>
            )}
            {c.mode === "host" && members.length > 0 && (
              <div class="mt-4 border-t border-line pt-3">
                <div class="text-[12px] font-medium text-ink-2">本月成员（{members.length}）</div>
                <ul class="m-0 mt-1.5 grid list-none gap-1 p-0">
                  {members.map((m) => (
                    <li class="flex items-center justify-between gap-2 rounded-lg px-1 py-1 text-[12.5px] hover:bg-surface-2">
                      <span class="min-w-0 truncate">
                        <b class="font-medium">{m.display_name}</b>
                        <span class="ml-1.5 text-[11.5px] text-ink-3">
                          同步于 <Ago at={m.updated_at} />
                        </span>
                      </span>
                      {confirmPeer === m.peer_id ? (
                        <span class="flex flex-none gap-1">
                          <button
                            type="button"
                            class="btn btn-sm text-bad"
                            disabled={busy === m.peer_id}
                            onClick={async () => {
                              const r = await post({ remove_peer: m.peer_id }, m.peer_id);
                              setConfirmPeer("");
                              if (r) toast.success(`已移除 ${m.display_name}`, "对方仍持有密钥时会在下次同步重新加入；如需拒绝请重置密钥");
                            }}
                          >
                            确认移除
                          </button>
                          <button type="button" class="btn btn-ghost btn-sm" onClick={() => setConfirmPeer("")}>
                            取消
                          </button>
                        </span>
                      ) : (
                        <button type="button" class="btn btn-ghost btn-sm flex-none" onClick={() => setConfirmPeer(m.peer_id)}>
                          <UserMinus size={13} /> 移除
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        ) : (
          <section class="mt-5 rounded-xl border border-line p-3.5">
            <div class="flex items-center gap-1.5 text-[12.5px] font-semibold text-ink-2">
              <Link2 size={14} /> 好友的房间
            </div>
            <div class="mt-2.5 grid gap-3">
              <Field label="粘贴邀请信息（可选）" hint="粘贴好友发来的整段邀请文字，会自动填好下面两项。">
                <textarea
                  class="field min-h-[64px] py-2 leading-relaxed"
                  rows={2}
                  placeholder="「刻度」联机排行榜邀请…"
                  onInput={(e) => {
                    const p = parseInvite((e.target as HTMLTextAreaElement).value);
                    setD((x) => ({ ...x, remote_hub_url: p.url ?? x.remote_hub_url, room_token: p.token ?? x.room_token }));
                  }}
                />
              </Field>
              <Field label="房间地址">
                <input class="field h-9" value={d.remote_hub_url} placeholder="https://example.com/llm-monitor/" onInput={(e) => set("remote_hub_url", (e.target as HTMLInputElement).value)} />
              </Field>
              <Field label="房间密钥" hint={c.mode === "client" && c.room_token ? "已保存密钥；留空则沿用。" : undefined}>
                <span class="relative block">
                  <input
                    class="field h-9 w-full pr-9 font-mono text-[12.5px]"
                    type={reveal ? "text" : "password"}
                    autoComplete="off"
                    value={d.room_token}
                    placeholder="好友提供的房间密钥"
                    onInput={(e) => set("room_token", (e.target as HTMLInputElement).value)}
                  />
                  <button type="button" class="btn btn-ghost btn-icon btn-sm absolute top-1/2 right-1 -translate-y-1/2" aria-label={reveal ? "隐藏密钥" : "显示密钥"} onClick={() => setReveal((x) => !x)}>
                    {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </span>
              </Field>
            </div>
            {c.mode === "client" && c.last_sync_at && (
              <div class={`mt-3 flex items-start gap-1.5 text-[12px] ${c.last_sync_ok ? "text-good" : "text-bad"}`}>
                {c.last_sync_ok ? <CircleCheck size={14} class="mt-px flex-none" /> : <CircleAlert size={14} class="mt-px flex-none" />}
                <span>
                  {c.last_sync_ok ? "连接正常" : c.last_sync_error} · <Ago at={c.last_sync_at} />
                </span>
              </div>
            )}
          </section>
        )}

        <section class="mt-5 grid gap-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <Toggle on={d.share_roi} onChange={(x) => set("share_roi", x)}>
              公开月费与回本倍数
            </Toggle>
            {d.mode === "client" && (
              <Seg label="自动同步间隔" value={String(d.sync_interval_sec)} onChange={(x) => set("sync_interval_sec", Number(x))} options={INTERVALS} />
            )}
          </div>
          <div class="flex items-start gap-2 rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-[12px] leading-relaxed text-ink-3">
            <ShieldCheck size={15} class="mt-0.5 flex-none text-good" />
            <span>
              联机只发送自然月汇总：昵称、等效美金、Token、各工具的美金与 Token，以及（可选）月费与回本倍数。不发送项目名、文件路径、会话 ID、主机名或任何明细。
            </span>
          </div>
        </section>
      </div>

      <div class="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
        <button type="button" class="btn" onClick={onClose}>
          取消
        </button>
        <button type="button" class="btn btn-primary" disabled={busy === "save" || (!dirty && !(d.mode === "client" && d.enabled))} onClick={() => void save()}>
          {busy === "save" && <Spinner size={13} />}
          {d.mode === "client" && d.enabled ? "保存并测试连通性" : "保存"}
        </button>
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

function InviteCard({ v, onSettings }: { v: LeaderboardView; onSettings: () => void }) {
  const c = v.config;
  const hosting = c.enabled && c.mode === "host" && !!c.room_token;
  return (
    <div class="lb-invite mt-3 flex flex-col items-start gap-3 rounded-xl border border-dashed border-line-2 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex items-start gap-3">
        <span class="grid h-10 w-10 flex-none place-items-center rounded-xl border border-line bg-surface text-ink-2">
          <Users size={18} />
        </span>
        <div>
          <div class="text-[13.5px] font-semibold">只有你一个人在榜上</div>
          <div class="mt-0.5 text-[12.5px] leading-relaxed text-ink-3">
            {hosting ? "复制房间邀请信息发给好友，即可开启本月用量 PK。" : c.enabled ? "好友加入同一个房间后，这里会显示所有人的本月用量。" : "开启联机并作为房主，再把房间邀请信息发给好友，即可开启本月用量 PK。"}
          </div>
        </div>
      </div>
      <div class="flex flex-none gap-2">
        {hosting ? (
          <button
            type="button"
            class="btn btn-primary btn-sm"
            onClick={async () => {
              const ok = await copyText(inviteText(readInviteUrl().trim(), c.room_token));
              if (ok) toast.success("已复制邀请信息", "发给好友，对方在「加入好友房间」里粘贴即可");
              else toast.error("复制失败", "浏览器拒绝访问剪贴板");
            }}
          >
            <Link2 size={13} /> 复制房间邀请
          </button>
        ) : null}
        <button type="button" class={`btn btn-sm ${hosting ? "" : "btn-primary"}`} onClick={onSettings}>
          <Settings2 size={13} /> {c.enabled ? "联机设置" : "开启联机"}
        </button>
      </div>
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

export function Leaderboard() {
  const [pref, setPref] = useState(readPref);
  const [month, setMonth] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const params = new URLSearchParams({ sort: pref.sort, tool: pref.tool });
  if (month) params.set("month", month);
  const q = useApi<LeaderboardView>(`leaderboard?${params}`, { refreshMs: 60_000 });
  const v = q.data;
  const change = (p: Partial<typeof pref>) => {
    const next = { ...pref, ...p };
    setPref(next);
    savePref(next);
  };

  async function syncNow() {
    setSyncing(true);
    try {
      const r = await api<LeaderboardView>("leaderboard/config", { sync_now: true });
      invalidateAll();
      if (r.sync && !r.sync.ok) toast.error("同步失败", r.sync.error ?? "未知错误");
      else toast.success("已同步", r.config.mode === "client" && r.config.enabled ? `房间内 ${r.members} 人` : "本机汇总已更新");
    } catch (ex) {
      toast.error("同步失败", (ex as Error).message);
    } finally {
      setSyncing(false);
    }
  }

  const list = v?.entries ?? [];
  const metricVals = list.map((e) => e.value ?? 0);
  const top = Math.max(0, ...metricVals);
  const proportional = pref.sort !== "roi" && pref.tool === "all";
  const me = list.find((e) => e.is_self);
  const metricLabel = SORT_OPTIONS.find((o) => o.value === pref.sort)!.label;
  const shownMonth = v?.month ?? month ?? "";

  const summary = useMemo(() => {
    if (!v) return null;
    const ranked = v.entries.length;
    return { ranked, me };
  }, [v, me]);

  return (
    <>
      <PageHeader
        title="联机排行榜"
        eyebrow={
          <>
            <Trophy size={13} /> 本月用量 PK
          </>
        }
        meta={v ? <RoomStatus v={v} /> : <Skeleton class="h-4 w-40" />}
        actions={
          <>
            <button type="button" class="btn" disabled={!v || syncing} onClick={() => void syncNow()}>
              {syncing ? <Spinner size={14} /> : <RefreshCw size={14} />}
              立即同步
            </button>
            <button type="button" class="btn" disabled={!v} onClick={() => setOpen(true)}>
              <Settings2 size={14} />
              联机设置
            </button>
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
              <div class="text-[11.5px] text-ink-3">{monthLabel(shownMonth)}成员</div>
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
                  <Row e={e} list={list} sort={pref.sort} tool={pref.tool} scale={proportional && top > 0 ? (e.value ?? 0) / top : 1} />
                ))}
              </ol>
            ) : (
              <Empty
                compact
                icon={<Trophy size={20} strokeWidth={1.7} />}
                title={pref.tool === "all" ? "这个月还没有数据" : `${monthLabel(shownMonth)}没有人用过 ${TOOL_META[pref.tool as Tool].name}`}
                desc={pref.tool === "all" ? "有用量后会自动出现在榜单上。" : "换个工具或切回「全部工具」看看。"}
              />
            )}
            {v.unranked.length > 0 && (
              <div class="border-t border-line px-4 py-2.5 text-[12px] text-ink-3">
                未参与排名：{v.unranked.map((e) => e.display_name).join("、")}（未公开月费，或本月没有包月工具）
              </div>
            )}
          </div>

          {v.members <= 1 && <InviteCard v={v} onSettings={() => setOpen(true)} />}

          <p class="m-0 mt-3 text-[11.5px] leading-relaxed text-ink-3">
            按自然月（{v.timezone}）统计。等效美金为 API 等价费用；回本倍数 = 包月工具的等效美金 ÷ 这些工具当月的月费合计，按量计费的工具不计入。
            {v.config.mode === "client" && v.config.enabled ? ` 每 ${Math.round(v.config.sync_interval_sec / 60)} 分钟自动同步一次。` : ""}
          </p>
        </div>
      )}

      <Drawer open={open} onClose={() => setOpen(false)} label="联机设置" width={520}>
        {v && <SettingsBody key={v.config.updated_at} v={v} onClose={() => setOpen(false)} />}
      </Drawer>
    </>
  );
}
