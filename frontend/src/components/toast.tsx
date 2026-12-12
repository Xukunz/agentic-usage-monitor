import { signal } from "@preact/signals";
import { CircleCheck, CircleX, Info, X } from "lucide-preact";

type Kind = "success" | "error" | "info";
interface ToastItem {
  id: number;
  kind: Kind;
  title: string;
  desc?: string;
  ms: number;
  state: "open" | "closing";
}

const items = signal<ToastItem[]>([]);
let seq = 0;

function close(id: number) {
  const cur = items.peek().find((t) => t.id === id);
  if (!cur || cur.state === "closing") return;
  items.value = items.peek().map((t) => (t.id === id ? { ...t, state: "closing" } : t));
  setTimeout(() => {
    items.value = items.peek().filter((t) => t.id !== id);
  }, 200);
}

function push(kind: Kind, title: string, desc?: string, ms = 3800) {
  const id = ++seq;
  items.value = [...items.peek().slice(-3), { id, kind, title, desc, ms, state: "open" }];
  return id;
}

export const toast = {
  success: (title: string, desc?: string) => push("success", title, desc),
  error: (title: string, desc?: string) => push("error", title, desc, 6000),
  info: (title: string, desc?: string) => push("info", title, desc),
};

const ICON = {
  success: <CircleCheck size={17} strokeWidth={2} class="text-good" />,
  error: <CircleX size={17} strokeWidth={2} class="text-bad" />,
  info: <Info size={17} strokeWidth={2} class="text-info" />,
};

function ToastCard({ t }: { t: ToastItem }) {
  return (
    <div
      class="toast pointer-events-auto relative overflow-hidden rounded-xl border border-line-2 bg-surface shadow-pop"
      data-state={t.state}
      role={t.kind === "error" ? "alert" : "status"}
    >
      <div class="flex items-start gap-3 py-3 pr-10 pl-3.5">
        <span class="mt-px">{ICON[t.kind]}</span>
        <div class="min-w-0">
          <div class="text-[13px] font-semibold text-ink">{t.title}</div>
          {t.desc && <div class="mt-0.5 text-[12.5px] leading-relaxed text-ink-2">{t.desc}</div>}
        </div>
      </div>
      <button
        class="btn btn-ghost btn-icon absolute top-2 right-2 !h-6 !w-6 !rounded-md"
        aria-label="关闭通知"
        onClick={() => close(t.id)}
      >
        <X size={14} />
      </button>
      <span
        class="toast-timer absolute inset-x-0 bottom-0 h-[2px] bg-line-3"
        style={{ animationDuration: `${t.ms}ms` }}
        onAnimationEnd={() => close(t.id)}
      />
    </div>
  );
}

export function Toaster() {
  return (
    <div
      class="pointer-events-none fixed top-[64px] right-3 left-3 z-[80] flex flex-col items-stretch gap-2 sm:left-auto sm:w-[360px]"
      aria-live="polite"
    >
      {items.value.map((t) => (
        <ToastCard key={t.id} t={t} />
      ))}
    </div>
  );
}
