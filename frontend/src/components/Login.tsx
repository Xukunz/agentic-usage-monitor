import { Eye, EyeOff, LogIn, ShieldCheck, Ticket, UserPlus } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { api, ApiError, loadSession } from "../lib/api";
import { invalidateAll } from "../lib/query";
import type { User } from "../lib/types";
import { ThemeToggle } from "./Header";
import { LogoMark } from "./icons";
import { Seg, Spinner } from "./ui";

type Mode = "login" | "register";

const INVITE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/;
const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/;

/** 注册链接：…/#/register?invite=XXXX-XXXX-XXXX */
function inviteFromHash(): string {
  const m = location.hash.match(/^#\/?register(?:\?(.*))?$/);
  if (!m) return "";
  return (new URLSearchParams(m[1] ?? "").get("invite") ?? "").trim().toUpperCase();
}

export function registerLink(code: string) {
  const root = location.origin + location.pathname.replace(/index\.html$/, "");
  return `${root}#/register?invite=${encodeURIComponent(code)}`;
}

function PasswordInput({
  value,
  onInput,
  autoComplete,
  placeholder,
}: {
  value: string;
  onInput: (v: string) => void;
  autoComplete: string;
  placeholder?: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <div class="relative">
      <input
        class="field h-10 w-full pr-10"
        type={show ? "text" : "password"}
        autoComplete={autoComplete}
        value={value}
        placeholder={placeholder}
        maxLength={128}
        onInput={(e) => onInput((e.target as HTMLInputElement).value)}
      />
      <button
        type="button"
        class="btn btn-ghost btn-icon absolute top-1 right-1 !h-8 !w-8"
        aria-label={show ? "隐藏密码" : "显示密码"}
        onClick={() => setShow(!show)}
      >
        {show ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  );
}

function Label({ text, hint, children }: { text: string; hint?: string; children: ComponentChildren }) {
  return (
    <label class="grid gap-1 text-[11.5px] text-ink-3">
      {text}
      {children}
      {hint && <span class="text-ink-4">{hint}</span>}
    </label>
  );
}

export function Login() {
  const preset = inviteFromHash();
  const [mode, setMode] = useState<Mode>(preset ? "register" : "login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [invite, setInvite] = useState(preset);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const reg = mode === "register";
  const problem = !username.trim()
    ? "请输入用户名"
    : !password
      ? "请输入密码"
      : reg && !INVITE_RE.test(invite.trim().toUpperCase())
        ? "邀请码格式为 XXXX-XXXX-XXXX"
        : reg && !USERNAME_RE.test(username.trim())
          ? "用户名为 3–32 位字母、数字或 _ . -，以字母或数字开头"
          : reg && password.length < 8
            ? "密码至少 8 位"
            : reg && password !== confirm
              ? "两次输入的密码不一致"
              : "";

  async function submit(e: Event) {
    e.preventDefault();
    if (problem) return setError(problem);
    setBusy(true);
    setError("");
    try {
      if (reg) {
        await api<{ user: User }>("auth/register", {
          invite_code: invite.trim().toUpperCase(),
          username: username.trim(),
          display_name: displayName.trim() || null,
          password,
        });
      } else {
        await api<{ user: User }>("auth/login", { username: username.trim(), password });
      }
      if (/^#\/?register/.test(location.hash)) history.replaceState(null, "", location.pathname + location.search + "#/overview");
      invalidateAll();
      await loadSession();
    } catch (ex) {
      const err = ex as ApiError;
      setError(err.status === 429 ? err.message || "尝试次数过多，请稍后再试" : err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div class="backdrop" aria-hidden="true" />
      <div class="fixed top-3 right-3 z-10 sm:top-4 sm:right-5">
        <ThemeToggle />
      </div>
      <main class="flex min-h-dvh items-start justify-center px-4 pt-[9vh] pb-10 sm:items-center sm:pt-0">
        <div class="anim-fade-up w-full max-w-[400px]">
          <div class="mb-6 flex flex-col items-center text-center">
            <LogoMark size={44} />
            <h1 class="m-0 mt-3 text-[22px] font-semibold tracking-[-0.02em]">刻度</h1>
            <div class="mt-1 text-[12.5px] text-ink-3">LLM 用量遥测 · {reg ? "使用邀请码注册" : "登录你的账号"}</div>
          </div>
          <form class="card p-5 sm:p-6" onSubmit={(e) => void submit(e)} noValidate>
            <Seg<Mode>
              label="登录或注册"
              class="w-full [&>.seg-item]:flex-1"
              value={mode}
              onChange={(m) => {
                setMode(m);
                setError("");
              }}
              options={[
                { value: "login", label: "登录", icon: <LogIn size={13} /> },
                { value: "register", label: "邀请码注册", icon: <Ticket size={13} /> },
              ]}
            />
            <div class="mt-5 grid gap-3.5">
              {reg && (
                <Label text="邀请码" hint="向管理员索取；邀请链接会自动填好">
                  <input
                    class="field h-10 font-mono tracking-wider uppercase"
                    value={invite}
                    placeholder="XXXX-XXXX-XXXX"
                    autoComplete="off"
                    spellcheck={false}
                    maxLength={14}
                    onInput={(e) => setInvite((e.target as HTMLInputElement).value)}
                  />
                </Label>
              )}
              <Label text="用户名" hint={reg ? "用于登录，注册后不能修改" : undefined}>
                <input
                  class="field h-10"
                  value={username}
                  autoComplete="username"
                  autoCapitalize="off"
                  spellcheck={false}
                  maxLength={32}
                  onInput={(e) => setUsername((e.target as HTMLInputElement).value)}
                />
              </Label>
              {reg && (
                <Label text="昵称（可选）" hint="显示在排行榜上，随时可以修改">
                  <input class="field h-10" value={displayName} maxLength={24} placeholder="默认同用户名" onInput={(e) => setDisplayName((e.target as HTMLInputElement).value)} />
                </Label>
              )}
              <Label text="密码" hint={reg ? "至少 8 位" : undefined}>
                <PasswordInput value={password} onInput={setPassword} autoComplete={reg ? "new-password" : "current-password"} />
              </Label>
              {reg && (
                <Label text="确认密码">
                  <PasswordInput value={confirm} onInput={setConfirm} autoComplete="new-password" />
                </Label>
              )}
            </div>
            {error && (
              <div role="alert" class="mt-3 rounded-lg border border-[color-mix(in_oklab,var(--bad)_30%,transparent)] bg-[color-mix(in_oklab,var(--bad)_7%,transparent)] px-3 py-2 text-[12.5px] text-bad">
                {error}
              </div>
            )}
            <button type="submit" class="btn btn-primary mt-4 h-10 w-full" disabled={busy}>
              {busy ? <Spinner size={14} /> : reg ? <UserPlus size={15} /> : <LogIn size={15} />}
              {reg ? "注册并登录" : "登录"}
            </button>
            <div class="mt-4 flex items-start gap-2 rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-[12px] leading-relaxed text-ink-3">
              <ShieldCheck size={15} class="mt-0.5 flex-none text-good" />
              <span>
                {reg
                  ? "每个账号的用量、会话与节点数据互相隔离；排行榜只展示昵称与月度汇总，可在个人设置中关闭。"
                  : "还没有账号？请向管理员索取邀请码，然后切换到「邀请码注册」。"}
              </span>
            </div>
          </form>
        </div>
      </main>
    </>
  );
}
