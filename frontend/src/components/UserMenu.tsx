import { signal } from "@preact/signals";
import { ChevronDown, CircleArrowUp, Eye, EyeOff, KeyRound, LogOut, Monitor, Plug, RefreshCw, Settings2, ShieldCheck, Terminal, Ticket, Trash2, UserCog, Users } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, del, initialPassword, logout, session } from "../lib/api";
import { fmtFullDateTime, fmtInt } from "../lib/format";
import { invalidateAll } from "../lib/query";
import { collectorLatest, collectorOutdated, nodes, timezone } from "../lib/store";
import type { AdminUser, Invite, InviteStatus, User } from "../lib/types";
import { OsIcon } from "./icons";
import { registerLink } from "./Login";
import { toast } from "./toast";
import { Ago, CloseButton, CopyButton, Drawer, Empty, ErrorState, Field, Popover, Seg, Skeleton, Spinner, Toggle, copyText, type SegOption } from "./ui";

/** 当前打开的账号面板；排行榜等页面也可以直接打开 */
export type Panel = "collector" | "settings" | "admin";
export const accountPanel = signal<Panel | null>(null);

/** Hub 地址：当前页面所在路径（直连为内网地址，经网关为公网子路径），不带末尾斜杠 */
export function hubBase() {
  return (location.origin + location.pathname.replace(/index\.html$/, "")).replace(/\/+$/, "");
}

const mask = (t: string) => (t.length > 8 ? `${t.slice(0, 3)}${"•".repeat(18)}${t.slice(-4)}` : "•".repeat(12));

function initials(name: string) {
  const s = name.trim();
  if (!s) return "?";
  const first = [...s][0];
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

export function Avatar({ user, size = 28 }: { user: Pick<User, "display_name" | "role">; size?: number }) {
  return (
    <span
      class={`grid flex-none place-items-center rounded-full font-semibold select-none ${user.role === "admin" ? "bg-inverse text-inverse-ink" : "bg-surface-3 text-ink-2 ring-1 ring-line-2"}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.44) }}
      aria-hidden="true"
    >
      {initials(user.display_name)}
    </span>
  );
}

function PanelHead({ icon, title, sub, onClose }: { icon: ComponentChildren; title: string; sub?: ComponentChildren; onClose: () => void }) {
  return (
    <div class="flex items-start gap-3 border-b border-line px-5 py-4">
      <span class="mt-0.5 grid h-9 w-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-ink-2">{icon}</span>
      <div class="min-w-0 flex-1">
        <div class="text-[15px] font-semibold tracking-tight">{title}</div>
        {sub && <div class="mt-0.5 text-[12px] leading-relaxed text-ink-3">{sub}</div>}
      </div>
      <CloseButton onClick={onClose} />
    </div>
  );
}

function Section({ title, aside, children }: { title: string; aside?: ComponentChildren; children: ComponentChildren }) {
  return (
    <section class="border-b border-line px-5 py-4 last:border-0">
      <div class="mb-2.5 flex items-center justify-between gap-2">
        <h3 class="eyebrow m-0">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Code({ text, copy, what, preview, wrap }: { text: string; copy?: string; what: string; preview?: string; wrap?: boolean }) {
  return (
    <div class="group relative">
      <pre class={`m-0 overflow-x-auto rounded-lg border border-line bg-surface-2 px-3 py-2.5 pr-20 font-mono text-[12px] leading-relaxed text-ink-2 ${wrap ? "break-all whitespace-pre-wrap" : "whitespace-pre"}`}>{text}</pre>
      <div class="absolute top-1.5 right-1.5">
        <CopyButton text={copy ?? text} what={what} preview={preview ?? text} />
      </div>
    </div>
  );
}

function Step({ n, children }: { n: number; children: ComponentChildren }) {
  return (
    <li class="flex gap-2.5">
      <span class="mt-px grid h-5 w-5 flex-none place-items-center rounded-full border border-line-2 bg-surface-2 text-[11px] font-semibold text-ink-2 tabular-nums">{n}</span>
      <div class="min-w-0 flex-1 text-[12.5px] leading-relaxed text-ink-2">{children}</div>
    </li>
  );
}

/* ───────────── 接入采集端 ───────────── */

type Os = "windows" | "linux";
const OS_OPTIONS: SegOption<Os>[] = [
  { value: "windows", label: "Windows", icon: <Monitor size={13} /> },
  { value: "linux", label: "Linux / macOS", icon: <Terminal size={13} /> },
];

/** 抽屉打开时默认展示的系统；节点弹窗的「有新版本」会按节点系统预先设好 */
export const collectorOs = signal<Os | null>(null);

/** 一键安装 / 升级命令（与 Hub 的 /api/collector/install.ps1、install.sh 对应） */
export function collectorCommands(base: string, token?: string) {
  const ps = `& ([scriptblock]::Create((irm '${base}/api/collector/install.ps1')))`;
  const sh = `curl -fsSL ${base}/api/collector/install.sh | bash`;
  return {
    windows: { install: token ? `${ps} -Token ${token}` : ps, upgrade: `${ps} -Upgrade` },
    linux: { install: token ? `${sh} -s -- --token ${token}` : sh, upgrade: `${sh} -s -- --upgrade` },
  };
}

function CollectorPanel({ onClose }: { onClose: () => void }) {
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [show, setShow] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [withToken, setWithToken] = useState(false);
  const [os, setOs] = useState<Os>(collectorOs.peek() ?? (/Windows/i.test(navigator.userAgent) ? "windows" : "linux"));
  const base = hubBase();
  const latest = collectorLatest.value;
  const myNodes = nodes.value.filter((n) => n.last_seen_at);

  const load = () => {
    setError(null);
    api<{ token: string }>("account/token")
      .then((r) => setToken(r.token))
      .catch((ex) => setError(ex as Error));
  };
  useEffect(load, []);
  useEffect(() => () => void (collectorOs.value = null), []);

  async function reset() {
    setBusy(true);
    try {
      const r = await api<{ token: string }>("account/token", {});
      setToken(r.token);
      setShow(true);
      setConfirm(false);
      toast.success("已重置采集令牌", "旧令牌已失效，请在各采集端更新为新令牌");
    } catch (ex) {
      toast.error("重置失败", (ex as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const t = token ?? "";
  const shown = show ? t : mask(t);
  const real = collectorCommands(base, withToken && t ? t : undefined)[os];
  const masked = collectorCommands(base, withToken && t ? mask(t) : undefined)[os];
  const envText = (tok: string) => `HUB_URL=${base}\nMACHINE_ID=${os === "windows" ? "my-pc" : "my-linux"}\nINGEST_TOKEN=${tok}\nSYNC_SECONDS=60`;

  return (
    <>
      <PanelHead icon={<Plug size={17} />} title="接入采集端" sub="采集端在你的电脑上读取 Codex、Claude Code 等工具的本地日志，用你的个人令牌上报到这里。" onClose={onClose} />
      <div class="min-h-0 flex-1 overflow-y-auto">
        <Section title="我的采集令牌">
          {error ? (
            <ErrorState error={error} onRetry={load} />
          ) : token == null ? (
            <Skeleton class="h-10 w-full" />
          ) : (
            <>
              <div class="flex items-center gap-1.5">
                <code class="chip-mono flex h-9 min-w-0 flex-1 items-center overflow-x-auto rounded-lg border border-line bg-surface-2 px-3 whitespace-nowrap text-ink">{shown}</code>
                <button type="button" class="btn btn-icon h-9 w-9" aria-label={show ? "隐藏令牌" : "显示令牌"} title={show ? "隐藏" : "显示"} onClick={() => setShow(!show)}>
                  {show ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
                <CopyButton text={t} what="采集令牌" preview={mask(t)} />
              </div>
              <div class="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[12px] text-ink-3">
                <span class="inline-flex items-center gap-1.5">
                  <ShieldCheck size={13} class="text-good" /> 只能上报你自己的数据，不能读取任何页面。请勿分享。
                </span>
                {confirm ? (
                  <span class="inline-flex items-center gap-1.5">
                    <span class="text-warn">旧令牌会立即失效</span>
                    <button type="button" class="btn btn-sm" onClick={() => setConfirm(false)}>
                      取消
                    </button>
                    <button type="button" class="btn btn-sm btn-primary" disabled={busy} onClick={() => void reset()}>
                      {busy && <Spinner size={12} />}确认重置
                    </button>
                  </span>
                ) : (
                  <button type="button" class="btn btn-sm" onClick={() => setConfirm(true)}>
                    <RefreshCw size={12} /> 重置令牌
                  </button>
                )}
              </div>
            </>
          )}
        </Section>
        <Section title="首次安装 · 复制即用" aside={<Seg<Os> label="操作系统" value={os} onChange={setOs} options={OS_OPTIONS} />}>
          <ol class="m-0 grid list-none grid-cols-1 gap-3 p-0">
            <Step n={1}>
              {os === "windows" ? (
                <>
                  在要采集的电脑上打开 <b class="font-medium text-ink">PowerShell</b>（开始菜单搜索即可，无需管理员），粘贴运行：
                </>
              ) : (
                <>在要采集的 Linux / macOS 电脑上打开终端，粘贴运行：</>
              )}
              <div class="mt-1.5">
                <Code wrap text={masked.install} copy={real.install} what={os === "windows" ? "PowerShell 安装命令" : "安装命令"} preview={masked.install} />
              </div>
              <div class="mt-2">
                <Toggle on={withToken} onChange={setWithToken} disabled={!t}>
                  命令中包含我的令牌
                </Toggle>
              </div>
            </Step>
            <Step n={2}>
              {withToken ? "无需再输入任何内容。" : "按提示粘贴上面的采集令牌（输入时不显示）并回车。"}
              节点名默认用电脑名，可在命令末尾加 <code class="chip-mono">{os === "windows" ? "-NodeName 名字" : "--node-name 名字"}</code> 修改。
            </Step>
            <Step n={3}>
              {os === "windows"
                ? "脚本会自动检测 Python 3.10+（没有时可一键用 winget 安装）、创建独立环境、注册登录后自动运行的后台任务（不弹黑框），并立刻验证首次上报。"
                : "脚本会自动检测 Python 3.10+、创建独立环境，并注册 systemd --user（macOS 为 launchd）开机自启服务，立刻验证首次上报。"}
              约一分钟后顶栏会出现这台电脑的节点。
            </Step>
          </ol>
        </Section>
        <Section title="已有设备 · 一键升级" aside={latest ? <span class="chip-mono text-ink-3">最新 v{latest}</span> : undefined}>
          <Code wrap text={real.upgrade} what={os === "windows" ? "PowerShell 升级命令" : "升级命令"} />
          <p class="m-0 mt-2 text-[12px] leading-relaxed text-ink-3">
            自动读取本机已有配置，无需重填令牌：停止采集 → 下载并校验新版代码 → 只覆盖代码（保留配置与采集进度）→ 增量回填历史耗时与额度 → 重新启动。
            {os === "windows" && "用旧版 install.ps1 安装的节点同样适用。"}
          </p>
          {myNodes.length > 0 && (
            <ul class="m-0 mt-3 grid list-none gap-1.5 p-0">
              {myNodes.map((n) => {
                const old = collectorOutdated(n.collector_version, latest);
                return (
                  <li class="flex items-center gap-2 rounded-lg border border-line bg-surface-2 px-2.5 py-1.5 text-[12px]">
                    <OsIcon os={n.os} size={13} />
                    <span class="min-w-0 flex-1 truncate font-medium">{n.display_name}</span>
                    <span class="chip-mono text-ink-3">{n.collector_version ? `v${n.collector_version}` : "旧版"}</span>
                    {old ? (
                      <span class="chip tone-info">
                        <CircleArrowUp size={12} /> 有新版本
                      </span>
                    ) : (
                      <span class="chip tone-good">已是最新</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Section>
        <Section title="手动配置（可选）">
          <p class="m-0 mb-2 text-[12px] leading-relaxed text-ink-3">
            不用一键脚本时：下载 <a class="underline decoration-line-3 underline-offset-2 hover:text-ink" href={`${base}/api/collector/bundle.zip`}>采集端代码包</a>，解压后把下面的内容保存为同目录的{" "}
            <code class="chip-mono">.env</code>，安装 <code class="chip-mono">requirements-collector.txt</code> 后运行 <code class="chip-mono">python collector.py</code>。
          </p>
          <Code text={envText(show ? t : mask(t))} copy={envText(t)} what=".env 配置" preview={envText(mask(t))} />
        </Section>
      </div>
    </>
  );
}

/* ───────────── 个人设置 ───────────── */

function SettingsPanel({ user, onClose }: { user: User; onClose: () => void }) {
  const [name, setName] = useState(user.display_name);
  const [listed, setListed] = useState(user.show_in_leaderboard);
  const [roi, setRoi] = useState(user.share_roi);
  const [saving, setSaving] = useState(false);
  const [pw, setPw] = useState({ current: "", next: "", again: "" });
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState("");
  const dirty = name.trim() !== user.display_name || listed !== user.show_in_leaderboard || roi !== user.share_roi;

  async function save() {
    if (!name.trim()) return toast.error("昵称不能为空");
    setSaving(true);
    try {
      const r = await api<{ user: User }>("account/profile", { display_name: name.trim(), show_in_leaderboard: listed, share_roi: roi });
      session.value = r.user;
      setName(r.user.display_name);
      invalidateAll();
      toast.success("已保存个人设置");
    } catch (ex) {
      toast.error("保存失败", (ex as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function changePassword(e: Event) {
    e.preventDefault();
    setPwError("");
    if (pw.next.length < 8) return setPwError("新密码至少 8 位");
    if (pw.next !== pw.again) return setPwError("两次输入的新密码不一致");
    setPwBusy(true);
    try {
      await api("account/password", { current_password: pw.current, new_password: pw.next });
      setPw({ current: "", next: "", again: "" });
      initialPassword.value = false;
      toast.success("密码已修改", "其他设备上的登录已退出");
    } catch (ex) {
      setPwError((ex as ApiError).message);
    } finally {
      setPwBusy(false);
    }
  }

  const pwInput = (k: keyof typeof pw, label: string, auto: string) => (
    <Field label={label}>
      <input class="field h-9" type="password" autoComplete={auto} maxLength={128} value={pw[k]} onInput={(e) => setPw({ ...pw, [k]: (e.target as HTMLInputElement).value })} />
    </Field>
  );

  return (
    <>
      <PanelHead
        icon={<Settings2 size={17} />}
        title="个人设置"
        sub={
          <>
            用户名 <span class="font-medium text-ink-2">{user.username}</span> · {user.role === "admin" ? "管理员" : "成员"} · 注册于 {fmtFullDateTime(user.created_at, timezone.value)}
          </>
        }
        onClose={onClose}
      />
      <div class="min-h-0 flex-1 overflow-y-auto">
        <Section title="排行榜资料">
          <div class="grid gap-3">
            <Field label="昵称" hint="显示在排行榜上；登录仍使用用户名">
              <input class="field h-9" value={name} maxLength={24} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
            </Field>
            <div class="flex flex-wrap gap-2">
              <Toggle on={listed} onChange={setListed}>
                在排行榜中显示我
              </Toggle>
              <Toggle on={roi} onChange={setRoi} disabled={!listed}>
                公开回本倍数
              </Toggle>
            </div>
            <p class="m-0 text-[12px] leading-relaxed text-ink-3">
              排行榜只展示昵称、月度等效美金、Token 与各工具占比、最后活跃时间；回本倍数会间接透露月费，可以单独关闭。项目、会话、节点等明细始终只有你自己能看到。
            </p>
            <div class="flex justify-end">
              <button type="button" class="btn btn-primary" disabled={!dirty || saving} onClick={() => void save()}>
                {saving && <Spinner size={13} />}保存
              </button>
            </div>
          </div>
        </Section>
        <Section title="修改密码">
          <form class="grid gap-3" onSubmit={(e) => void changePassword(e)}>
            <input type="text" autoComplete="username" value={user.username} hidden readOnly />
            {pwInput("current", "当前密码", "current-password")}
            <div class="grid gap-3 sm:grid-cols-2">
              {pwInput("next", "新密码（至少 8 位）", "new-password")}
              {pwInput("again", "确认新密码", "new-password")}
            </div>
            {pwError && <div class="text-[12px] text-bad">{pwError}</div>}
            <div class="flex items-center justify-between gap-2">
              <span class="text-[12px] text-ink-3">修改后，其他设备上的登录会退出。</span>
              <button type="submit" class="btn" disabled={pwBusy || !pw.current || !pw.next}>
                {pwBusy && <Spinner size={13} />}
                <KeyRound size={13} /> 修改密码
              </button>
            </div>
          </form>
        </Section>
      </div>
    </>
  );
}

/* ───────────── 用户与邀请（管理员） ───────────── */

type Expiry = "1" | "7" | "30" | "0";
const EXPIRY_OPTIONS: SegOption<Expiry>[] = [
  { value: "1", label: "1 天" },
  { value: "7", label: "7 天" },
  { value: "30", label: "30 天" },
  { value: "0", label: "不过期" },
];

const STATUS: Record<InviteStatus, { label: string; tone: string }> = {
  open: { label: "可用", tone: "tone-good" },
  used: { label: "已使用", tone: "" },
  expired: { label: "已过期", tone: "tone-warn" },
};

function inviteMessage(code: string, expiresAt: string | null) {
  return [
    "「刻度」邀请你加入 LLM 用量排行榜",
    `注册链接：${registerLink(code)}`,
    `邀请码：${code}${expiresAt ? `（${fmtFullDateTime(expiresAt, timezone.value)} 前有效，只能使用一次）` : "（只能使用一次）"}`,
    "注册后点右上角头像 →「接入采集端」，按说明在自己的电脑上配置采集端即可。",
  ].join("\n");
}

function AdminPanel({ onClose }: { onClose: () => void }) {
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [expiry, setExpiry] = useState<Expiry>("7");
  const [busy, setBusy] = useState("");
  const [fresh, setFresh] = useState<{ code: string; expires_at: string | null } | null>(null);

  const load = () => {
    setError(null);
    Promise.all([api<{ users: AdminUser[] }>("admin/users"), api<{ invites: Invite[] }>("admin/invites")])
      .then(([u, i]) => {
        setUsers(u.users);
        setInvites(i.invites);
      })
      .catch((ex) => setError(ex as Error));
  };
  useEffect(load, []);

  async function create() {
    setBusy("create");
    try {
      const r = await api<{ code: string; expires_at: string | null; invites: Invite[] }>("admin/invites", { expires_days: expiry === "0" ? null : Number(expiry) });
      setInvites(r.invites);
      setFresh({ code: r.code, expires_at: r.expires_at });
      const ok = await copyText(inviteMessage(r.code, r.expires_at));
      if (ok) toast.success("已生成并复制邀请", "把注册链接和邀请码发给好友即可");
      else toast.success("已生成邀请码", r.code);
    } catch (ex) {
      toast.error("生成失败", (ex as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function revoke(code: string) {
    setBusy(code);
    try {
      const r = await del<{ invites: Invite[] }>(`admin/invites/${encodeURIComponent(code)}`);
      setInvites(r.invites);
      if (fresh?.code === code) setFresh(null);
      toast.success("已作废邀请码", code);
    } catch (ex) {
      toast.error("作废失败", (ex as Error).message);
    } finally {
      setBusy("");
    }
  }

  const tz = timezone.value;
  return (
    <>
      <PanelHead icon={<UserCog size={17} />} title="用户与邀请" sub="好友用邀请码自助注册；每个账号的数据互相隔离，排行榜汇总所有开启上榜的成员。" onClose={onClose} />
      <div class="min-h-0 flex-1 overflow-y-auto">
        <Section title="邀请好友">
          <div class="flex flex-wrap items-center gap-2">
            <Seg<Expiry> label="有效期" value={expiry} onChange={setExpiry} options={EXPIRY_OPTIONS} />
            <button type="button" class="btn btn-primary" disabled={busy === "create"} onClick={() => void create()}>
              {busy === "create" ? <Spinner size={13} /> : <Ticket size={14} />}
              生成邀请码
            </button>
          </div>
          {fresh && (
            <div class="mt-3 rounded-xl border border-dashed border-line-2 bg-surface-2 p-3.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-mono text-[18px] font-semibold tracking-[0.12em]">{fresh.code}</span>
                <div class="flex gap-1.5">
                  <CopyButton text={fresh.code} label="复制邀请码" what="邀请码" />
                  <CopyButton text={inviteMessage(fresh.code, fresh.expires_at)} label="复制链接 + 邀请码" what="邀请信息" preview={registerLink(fresh.code)} />
                </div>
              </div>
              <div class="mt-1.5 truncate text-[12px] text-ink-3">{registerLink(fresh.code)}</div>
            </div>
          )}
        </Section>
        {error ? (
          <div class="p-5">
            <ErrorState error={error} onRetry={load} />
          </div>
        ) : (
          <>
            <Section title={`用户 · ${users?.length ?? "…"}`}>
              {!users ? (
                <Skeleton class="h-24 w-full" />
              ) : (
                <ul class="m-0 grid list-none gap-1 p-0">
                  {users.map((u) => (
                    <li class="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-surface-2">
                      <Avatar user={u} size={30} />
                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-1.5">
                          <span class="truncate text-[13.5px] font-semibold">{u.display_name}</span>
                          {u.role === "admin" && <span class="chip !h-5 !px-1.5 !text-[11px]">管理员</span>}
                          {!u.show_in_leaderboard && <span class="chip !h-5 !px-1.5 !text-[11px] text-ink-3">不上榜</span>}
                        </div>
                        <div class="truncate text-[11.5px] text-ink-3">
                          {u.username} · {fmtInt(u.events)} 条记录 · {u.nodes} 个节点
                        </div>
                      </div>
                      <div class="flex-none text-right text-[11.5px] text-ink-3">
                        {u.last_seen_at ? (
                          <>
                            心跳 <Ago at={u.last_seen_at} />
                          </>
                        ) : (
                          "未接入采集端"
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <p class="m-0 mt-2 text-[11.5px] leading-relaxed text-ink-4">
                删除账号及其全部数据：在服务器项目目录运行 <code class="chip-mono">python hub.py delete-user 用户名</code>；重设密码：<code class="chip-mono">python hub.py passwd 用户名</code>。
              </p>
            </Section>
            <Section title="邀请码">
              {!invites ? (
                <Skeleton class="h-16 w-full" />
              ) : !invites.length ? (
                <Empty compact icon={<Ticket size={18} strokeWidth={1.7} />} title="还没有邀请码" desc="生成后在这里查看使用情况。" />
              ) : (
                <ul class="m-0 grid list-none gap-1 p-0">
                  {invites.map((i) => (
                    <li class="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-surface-2">
                      <span class={`font-mono text-[12.5px] ${i.status === "open" ? "" : "text-ink-3 line-through decoration-ink-4"}`}>{i.code}</span>
                      <span class={`chip !h-5 !px-1.5 !text-[11px] ${STATUS[i.status].tone}`}>{STATUS[i.status].label}</span>
                      <span class="min-w-0 flex-1 truncate text-[11.5px] text-ink-3">
                        {i.used_by
                          ? `${i.used_by} 注册于 ${fmtFullDateTime(i.used_at!, tz)}`
                          : i.expires_at
                            ? `${i.status === "expired" ? "已于" : "有效至"} ${fmtFullDateTime(i.expires_at, tz)}${i.status === "expired" ? "过期" : ""}`
                            : "长期有效"}
                      </span>
                      {i.status === "open" && (
                        <span class="flex flex-none gap-1">
                          <CopyButton text={inviteMessage(i.code, i.expires_at)} label="复制" what="邀请信息" preview={registerLink(i.code)} />
                          <button type="button" class="btn btn-ghost btn-icon !h-7 !w-7" aria-label={`作废 ${i.code}`} title="作废" disabled={busy === i.code} onClick={() => void revoke(i.code)}>
                            {busy === i.code ? <Spinner size={12} /> : <Trash2 size={14} />}
                          </button>
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          </>
        )}
      </div>
    </>
  );
}

/* ───────────── 顶栏头像菜单 ───────────── */

function MenuItem({ icon, children, onClick, tone = "" }: { icon: ComponentChildren; children: ComponentChildren; onClick: () => void; tone?: string }) {
  return (
    <button type="button" role="menuitem" class={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-surface-3 ${tone}`} onClick={onClick}>
      <span class="grid w-4 place-items-center text-ink-3">{icon}</span>
      {children}
    </button>
  );
}

export function UserMenu() {
  const user = session.value;
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = accountPanel.value;
  if (!user) return null;
  const go = (p: Panel) => {
    setOpen(false);
    accountPanel.value = p;
  };
  const close = () => (accountPanel.value = null);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        class="btn btn-ghost !h-9 gap-2 !rounded-full !pr-2 !pl-1"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`账号菜单：${user.display_name}`}
        onClick={() => setOpen(!open)}
      >
        <span class="relative">
          <Avatar user={user} />
          {initialPassword.value && <span class="absolute -top-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-surface bg-warn" title="仍在使用初始密码" />}
        </span>
        <span class="hidden max-w-[9em] truncate text-[13px] font-medium text-ink xl:inline">{user.display_name}</span>
        <ChevronDown size={14} class="hidden text-ink-3 sm:block" />
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} label="账号菜单" class="w-[248px] p-1.5">
        <div class="flex items-center gap-2.5 px-2.5 pt-2 pb-2.5">
          <Avatar user={user} size={34} />
          <div class="min-w-0">
            <div class="truncate text-[13.5px] font-semibold">{user.display_name}</div>
            <div class="truncate text-[11.5px] text-ink-3">
              {user.username} · {user.role === "admin" ? "管理员" : "成员"}
            </div>
          </div>
        </div>
        <div class="mb-1 h-px bg-line" />
        <div role="menu">
          <MenuItem icon={<Plug size={15} />} onClick={() => go("collector")}>
            接入采集端
          </MenuItem>
          <MenuItem icon={<Settings2 size={15} />} onClick={() => go("settings")}>
            个人设置
            {initialPassword.value && <span class="chip tone-warn ml-auto !h-5 !px-1.5 !text-[11px]">改密码</span>}
          </MenuItem>
          {user.role === "admin" && (
            <MenuItem icon={<Users size={15} />} onClick={() => go("admin")}>
              用户与邀请
            </MenuItem>
          )}
          <div class="my-1 h-px bg-line" />
          <MenuItem icon={<LogOut size={15} />} onClick={() => void logout()}>
            退出登录
          </MenuItem>
        </div>
      </Popover>
      <Drawer open={panel === "collector"} onClose={close} label="接入采集端" width={560}>
        <CollectorPanel onClose={close} />
      </Drawer>
      <Drawer open={panel === "settings"} onClose={close} label="个人设置" width={520}>
        <SettingsPanel key={user.id} user={user} onClose={close} />
      </Drawer>
      {user.role === "admin" && (
        <Drawer open={panel === "admin"} onClose={close} label="用户与邀请" width={600}>
          <AdminPanel onClose={close} />
        </Drawer>
      )}
    </>
  );
}

/** 管理员仍在使用自动生成的初始密码时的提醒条 */
export function InitialPasswordBanner() {
  const user = session.value;
  if (!initialPassword.value || user?.role !== "admin") return null;
  return (
    <div class="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[color-mix(in_oklab,var(--warn-fill)_35%,transparent)] bg-[color-mix(in_oklab,var(--warn-fill)_9%,var(--surface))] px-4 py-2.5 text-[12.5px]">
      <span class="inline-flex items-center gap-2 text-ink-2">
        <KeyRound size={14} class="text-warn" />
        你正在使用自动生成的初始密码（保存在服务器的 runtime/admin-initial-password.txt），请尽快修改。
      </span>
      <button type="button" class="btn btn-sm" onClick={() => (accountPanel.value = "settings")}>
        修改密码
      </button>
    </div>
  );
}
