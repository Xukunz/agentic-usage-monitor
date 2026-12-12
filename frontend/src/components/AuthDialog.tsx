import { KeyRound } from "lucide-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, authRequired, GATEWAY, getKey, setKey } from "../lib/api";
import { invalidateAll } from "../lib/query";
import { ingestNodes } from "../lib/store";
import type { NodesResponse } from "../lib/types";
import { Spinner } from "./ui";
import { LogoMark } from "./icons";

/** 直连模式的访问密钥对话框：密钥仅保存在本标签页的 sessionStorage */
export function AuthDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const open = authRequired.value && !GATEWAY;
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      class="m-auto w-[min(400px,calc(100vw-32px))] rounded-2xl border border-line-2 bg-surface p-0 text-ink shadow-pop backdrop:bg-[var(--overlay)] backdrop:backdrop-blur-sm"
      onClose={() => (authRequired.value = false)}
    >
      <form
        method="dialog"
        class="p-6"
        onSubmit={async (e) => {
          e.preventDefault();
          const k = value.trim();
          if (!k || busy) return;
          setBusy(true);
          setError("");
          setKey(k);
          try {
            // 先用心跳接口验证密钥，避免对话框关闭后又因 401 弹回
            const r = await api<NodesResponse>("nodes");
            ingestNodes(r.nodes, r.server_time);
            setValue("");
            authRequired.value = false;
            invalidateAll();
          } catch (err) {
            const st = (err as ApiError).status;
            setError(st === 401 ? "密钥无效，请核对 Hub 的 API_KEY" : (err as Error).message);
            authRequired.value = true;
          } finally {
            setBusy(false);
          }
        }}
      >
        <div class="mb-4 flex items-center gap-3">
          <LogoMark size={36} />
          <div>
            <h2 class="m-0 text-[16px] font-semibold">访问密钥</h2>
            <p class="m-0 mt-0.5 text-[12.5px] text-ink-3">Hub 已启用鉴权，请输入 API_KEY</p>
          </div>
        </div>
        <label class="relative block">
          <KeyRound size={14} class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3" />
          <input
            class="field h-10 w-full !pl-9"
            type="password"
            placeholder={getKey() ? "已保存密钥无效，请重新输入" : "API_KEY"}
            autocomplete="off"
            value={value}
            onInput={(e) => {
              setValue((e.target as HTMLInputElement).value);
              setError("");
            }}
            aria-invalid={!!error}
            aria-describedby={error ? "auth-error" : undefined}
            autofocus
          />
        </label>
        {error && (
          <p id="auth-error" class="m-0 mt-2 text-[12.5px] text-bad" role="alert">
            {error}
          </p>
        )}
        <p class="mt-2.5 mb-5 text-[12px] leading-relaxed text-ink-3">
          密钥仅保存在当前标签页（sessionStorage），关闭标签页即清除。
        </p>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn" onClick={() => (authRequired.value = false)}>
            取消
          </button>
          <button type="submit" class="btn btn-primary" disabled={!value.trim() || busy}>
            {busy && <Spinner size={13} />}
            {busy ? "验证中" : "连接"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
