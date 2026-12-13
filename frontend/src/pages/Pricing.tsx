import {
  BadgeDollarSign,
  Calculator,
  CornerDownRight,
  Database,
  Lock,
  Moon,
  Pencil,
  Plus,
  Save,
  Search,
  Tags,
  TriangleExclamationPoint,
  Undo2,
  X,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useMemo, useState } from "preact/hooks";
import { DataMeta, PageHeader } from "../components/common";
import { BrandTile } from "../components/icons";
import { toast } from "../components/toast";
import { Empty, ErrorState, Seg, Skeleton, Spinner } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { fmtCompact, fmtInt, fmtUsd } from "../lib/format";
import { invalidateAll, useApi, useApis } from "../lib/query";
import { modelFamily, TOOL_META, TOOLS } from "../lib/tools";
import type { Agg, Detail, PriceEntry, PriceUpdate, PricingResponse, Tool } from "../lib/types";
import { detailKey } from "./Overview";

/* ───────────── 定价工具函数 ───────────── */

const RATE_KEYS = ["input_per_1m", "output_per_1m", "cache_read_per_1m", "cache_write_per_1m"] as const;
const RATE_LABELS = ["输入", "输出", "缓存读", "缓存写"];

type Book = Record<string, PriceEntry>;
type Mode = "rate" | "alias";

interface Draft {
  mode: Mode;
  rates: string[];
  alias: string;
  peak: boolean;
}

/** 与 pricing.resolve 相同：沿别名链找到最终单价，缺失或循环返回 null */
function resolve(book: Book, pattern: string): PriceEntry | null {
  const seen = new Set<string>();
  let m = pattern;
  while (book[m] && !seen.has(m)) {
    seen.add(m);
    const p = book[m];
    if (!p.alias) return p;
    m = p.alias;
  }
  return null;
}

function fmtRate(v: number | null | undefined): string {
  if (v == null) return "—";
  return "$" + String(Number(v.toPrecision(6)));
}

const rateStr = (v: number | null | undefined) => (v == null ? "" : String(Number(v.toPrecision(8))));

function draftFrom(e: PriceEntry | undefined, book: Book): Draft {
  if (e?.alias) return { mode: "alias", rates: RATE_KEYS.map(() => ""), alias: e.alias, peak: !!e.supports_peak_pricing };
  // 覆盖 LiteLLM 条目时从其单价起步；全新模型留空
  const r = e ?? null;
  void book;
  return {
    mode: "rate",
    rates: RATE_KEYS.map((k) => rateStr(r?.[k])),
    alias: "",
    peak: !!r?.supports_peak_pricing,
  };
}

const num = (s: string) => (s.trim() === "" ? NaN : Number(s));

function changedFields(d: Draft, e: PriceEntry | undefined, book: Book) {
  const o = draftFrom(e, book);
  const rate = RATE_KEYS.map((_, i) => {
    if (d.mode !== "rate") return false;
    if (o.mode !== "rate") return true;
    const a = num(d.rates[i]);
    const b = num(o.rates[i]);
    return !(a === b || (Number.isNaN(a) && Number.isNaN(b)));
  });
  return {
    rate,
    mode: d.mode !== o.mode,
    alias: d.mode === "alias" && d.alias.trim() !== o.alias,
    peak: d.mode === "rate" && d.peak !== o.peak,
  };
}

function isDirty(d: Draft, e: PriceEntry | undefined, book: Book) {
  if (!e) return true;
  const c = changedFields(d, e, book);
  return c.mode || c.alias || c.peak || c.rate.some(Boolean);
}

function validate(pattern: string, d: Draft, book: Book): string | null {
  if (d.mode === "rate") {
    for (let i = 0; i < 4; i++) {
      const v = num(d.rates[i]);
      if (!Number.isFinite(v)) return `请填写「${RATE_LABELS[i]}」单价`;
      if (v < 0) return `「${RATE_LABELS[i]}」单价不能为负数`;
    }
    return null;
  }
  const a = d.alias.trim();
  if (!a) return "请填写别名目标";
  if (a === pattern) return "别名不能指向自己";
  if (!book[a]) return `价格库中没有「${a}」`;
  const seen = new Set([pattern]);
  let m: string | null = a;
  while (m && book[m]) {
    if (seen.has(m)) return "别名形成循环引用";
    seen.add(m);
    m = book[m].alias;
  }
  if (!resolve(book, a)) return `「${a}」没有可用的单价`;
  return null;
}

function toUpdate(pattern: string, d: Draft): PriceUpdate {
  if (d.mode === "alias") return { model_pattern: pattern, alias: d.alias.trim(), supports_peak_pricing: d.peak };
  const [input_per_1m, output_per_1m, cache_read_per_1m, cache_write_per_1m] = d.rates.map(num);
  return {
    model_pattern: pattern,
    alias: null,
    supports_peak_pricing: d.peak,
    input_per_1m,
    output_per_1m,
    cache_read_per_1m,
    cache_write_per_1m,
  };
}

function matches(book: Book, query: string, limit: number): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const out: [number, string][] = [];
  for (const k of Object.keys(book)) {
    const l = k.toLowerCase();
    const i = l.indexOf(q);
    if (i < 0) continue;
    const rank = (l === q ? 0 : i === 0 ? 1 : l.endsWith("/" + q) ? 1.5 : 2) * 1000 + l.length;
    out.push([rank, k]);
  }
  return out
    .sort((a, b) => a[0] - b[0])
    .slice(0, limit)
    .map((x) => x[1]);
}

/* ───────────── 行 ───────────── */

const GRID =
  "md:grid md:grid-cols-[minmax(0,1.75fr)_repeat(4,minmax(0,0.62fr))_minmax(0,0.95fr)_minmax(96px,auto)] md:items-center md:gap-3";

function Badges({ pattern, entry, resolved, usage }: { pattern: string; entry?: PriceEntry; resolved: PriceEntry | null; usage?: Agg }) {
  const out: ComponentChildren[] = [];
  if (entry?.source === "local")
    out.push(
      <span class="chip tone-brand" style={{ "--brand": "var(--info)" }}>
        本地覆盖
      </span>,
    );
  else if (entry) out.push(<span class="chip">{entry.source}</span>);
  if (entry?.alias)
    out.push(
      <span class="chip chip-mono" title={`按「${entry.alias}」的单价计费`}>
        <CornerDownRight size={11} />
        {entry.alias}
      </span>,
    );
  if (!resolved) {
    if (usage && usage.tokens === 0) out.push(<span class="chip">无 Token · 不计费</span>);
    else
      out.push(
        <span class="chip tone-warn">
          <TriangleExclamationPoint size={11} /> 待定价
        </span>,
      );
  }
  if (resolved?.supports_peak_pricing)
    out.push(
      <span class="chip" title="峰时按 2 倍计费，谷时原价" style={{ color: "var(--offpeak)" }}>
        <Moon size={11} /> 峰谷价
      </span>,
    );
  void pattern;
  return <div class="mt-1 flex flex-wrap gap-1">{out}</div>;
}

function PriceRow({
  pattern,
  book,
  usage,
  draft,
  saving,
  onEdit,
  onDraft,
  onCancel,
  onSave,
  readonly,
}: {
  readonly: boolean;
  pattern: string;
  book: Book;
  usage?: Agg;
  draft?: Draft;
  saving: boolean;
  onEdit: () => void;
  onDraft: (d: Draft) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const entry = book[pattern];
  const resolved = resolve(book, pattern);
  const editing = !!draft;
  const dirty = draft ? isDirty(draft, entry, book) : false;
  const changed = draft ? changedFields(draft, entry, book) : null;
  const error = draft ? validate(pattern, draft, book) : null;
  const listId = "alias-" + pattern.replace(/[^a-zA-Z0-9_-]/g, "_");
  const aliasOptions = draft?.mode === "alias" ? matches(book, draft.alias, 30).filter((k) => k !== pattern) : [];
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (!error && dirty) onSave();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div
      class={`relative border-b border-line px-4 py-3 last:border-b-0 sm:px-5 ${GRID} ${editing ? "bg-surface-2" : "transition-colors hover:bg-surface-2"}`}
      style={dirty ? { background: "color-mix(in oklab, var(--warn-fill) 7%, var(--surface))" } : undefined}
    >
      {dirty && <span class="absolute inset-y-0 left-0 w-[3px]" style={{ background: "var(--warn-fill)" }} />}
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <span class="truncate font-mono text-[12.5px] font-medium" title={pattern}>
            {pattern}
          </span>
          {dirty && <span class="chip tone-warn">未保存</span>}
        </div>
        {editing && draft ? (
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <Seg<Mode>
              label="定价方式"
              value={draft.mode}
              onChange={(mode) => onDraft({ ...draft, mode })}
              options={[
                { value: "rate", label: "单价" },
                { value: "alias", label: "别名" },
              ]}
            />
            {draft.mode === "rate" && (
              <label class={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] ${changed?.peak ? "text-warn" : "text-ink-2"}`}>
                <input type="checkbox" class="accent-[var(--offpeak)]" checked={draft.peak} onChange={(e) => onDraft({ ...draft, peak: (e.target as HTMLInputElement).checked })} />
                峰谷计价
              </label>
            )}
          </div>
        ) : (
          <Badges pattern={pattern} entry={entry} resolved={resolved} usage={usage} />
        )}
      </div>

      {editing && draft ? (
        draft.mode === "rate" ? (
          RATE_KEYS.map((_, i) => (
            <label class="mt-2 flex items-center gap-2 md:mt-0 md:block">
              <span class="w-14 flex-none text-[11.5px] text-ink-3 md:hidden">{RATE_LABELS[i]}</span>
              <input
                class={`field w-full text-right ${changed?.rate[i] ? "field-dirty" : ""}`}
                inputMode="decimal"
                autocomplete="off"
                spellcheck={false}
                aria-label={`${RATE_LABELS[i]}单价（美元 / 百万 Token）`}
                placeholder="0"
                value={draft.rates[i]}
                onInput={(e) => {
                  const rates = [...draft.rates];
                  rates[i] = (e.target as HTMLInputElement).value;
                  onDraft({ ...draft, rates });
                }}
                onKeyDown={keys}
              />
            </label>
          ))
        ) : (
          <div class="mt-2 md:col-span-4 md:mt-0">
            <input
              class={`field w-full font-mono text-[12.5px] ${changed?.alias || changed?.mode ? "field-dirty" : ""}`}
              list={listId}
              autocomplete="off"
              spellcheck={false}
              aria-label="别名目标模型"
              placeholder="输入价格库中的模型名，例如 claude-opus-5-5"
              value={draft.alias}
              onInput={(e) => onDraft({ ...draft, alias: (e.target as HTMLInputElement).value })}
              onKeyDown={keys}
            />
            <datalist id={listId}>
              {aliasOptions.map((k) => (
                <option value={k} />
              ))}
            </datalist>
          </div>
        )
      ) : (
        RATE_KEYS.map((k, i) => (
          <div class="mt-1 inline-flex w-1/2 items-baseline justify-between gap-2 pr-3 text-[12.5px] md:mt-0 md:block md:w-auto md:pr-0 md:text-right">
            <span class="text-[11.5px] text-ink-3 md:hidden">{RATE_LABELS[i]}</span>
            <span class={entry?.alias ? "text-ink-3" : resolved ? "font-medium" : "text-ink-4"} title={entry?.alias && resolved ? `经别名 ${entry.alias}` : undefined}>
              {fmtRate(resolved?.[k])}
            </span>
          </div>
        ))
      )}

      <div class="mt-2 text-[12px] md:mt-0 md:text-right">
        {editing ? (
          <span class={error ? "text-warn" : "text-ink-3"}>{error ?? (entry?.source === "local" ? "保存后重算历史费用" : "将创建本地覆盖")}</span>
        ) : usage ? (
          <>
            <div class="font-semibold">{fmtUsd(usage.cost_usd)}</div>
            <div class="text-[11.5px] text-ink-3">
              {fmtCompact(usage.tokens)} Token · {fmtInt(usage.events)} 轮
            </div>
          </>
        ) : (
          <span class="text-ink-4">{entry ? `更新于 ${entry.updated_at.slice(0, 10)}` : "—"}</span>
        )}
      </div>

      <div class="mt-2.5 flex justify-end gap-1.5 md:mt-0">
        {editing ? (
          <>
            <button type="button" class="btn btn-sm btn-ghost" onClick={onCancel} disabled={saving} title="放弃修改（Esc）">
              <X size={13} /> 取消
            </button>
            <button type="button" class="btn btn-sm btn-primary" onClick={onSave} disabled={saving || !!error || !dirty} title="保存并重算（Enter）">
              {saving ? <Spinner size={12} /> : <Save size={13} />}
              保存
            </button>
          </>
        ) : readonly ? null : (
          <button type="button" class="btn btn-sm" onClick={onEdit}>
            <Pencil size={12} /> {entry?.source === "local" ? "编辑" : resolved ? "覆盖" : "定价"}
          </button>
        )}
      </div>
    </div>
  );
}

function GroupHeader({ icon, title, sub, aside }: { icon: ComponentChildren; title: string; sub?: string; aside?: ComponentChildren }) {
  return (
    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
      <div class="flex min-w-0 items-center gap-3">
        {icon}
        <div class="min-w-0">
          <div class="truncate text-[14px] font-semibold">{title}</div>
          {sub && <div class="text-[12px] text-ink-3">{sub}</div>}
        </div>
      </div>
      {aside}
    </div>
  );
}

function ColumnHead() {
  return (
    <div class={`hidden border-b border-line bg-surface-2 px-4 py-2 text-[11.5px] font-medium text-ink-3 sm:px-5 ${GRID}`}>
      <span>模型</span>
      {RATE_LABELS.map((l) => (
        <span class="text-right">{l}</span>
      ))}
      <span class="text-right">历史用量</span>
      <span />
    </div>
  );
}

/* ───────────── 页面 ───────────── */

interface Item {
  pattern: string;
  usage?: Agg;
}

export function Pricing() {
  const p = useApi<PricingResponse>("pricing");
  const det = useApis<Detail>(TOOLS.map((t) => detailKey(t, "")));
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [extra, setExtra] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [newName, setNewName] = useState("");
  const [recalc, setRecalc] = useState(false);
  const [bulk, setBulk] = useState(false);

  const book: Book = p.data?.prices ?? {};
  const editable = p.data?.editable ?? false;
  const models = p.data?.models ?? [];

  const groups = useMemo(() => {
    const byTool = new Map<Tool | "other", Item[]>();
    const placed = new Set<string>();
    TOOLS.forEach((t, i) => {
      const d = det.data[i];
      if (!d) return;
      const items = Object.entries(d.model)
        .map(([pattern, usage]) => ({ pattern, usage }))
        .sort((a, b) => (b.usage.cost_usd || 0) - (a.usage.cost_usd || 0) || b.usage.tokens - a.usage.tokens);
      items.forEach((x) => placed.add(x.pattern));
      byTool.set(t, items);
    });
    for (const m of models) {
      if (placed.has(m)) continue;
      const fam = det.ready ? (modelFamily(m) ?? "other") : null;
      if (!fam) continue;
      byTool.set(fam, [...(byTool.get(fam) ?? []), { pattern: m }]);
    }
    const used = new Set(models);
    const local = Object.values(book)
      .filter((e) => e.source === "local" && !used.has(e.model_pattern))
      .map((e) => e.model_pattern)
      .sort();
    return { byTool, local };
  }, [det.data, det.ready, models, book]);

  const stats = useMemo(() => {
    let unpriced = 0;
    for (const items of groups.byTool.values())
      for (const x of items) if (!resolve(book, x.pattern) && (x.usage?.tokens ?? 1) > 0) unpriced++;
    return {
      used: models.length,
      unpriced,
      local: Object.values(book).filter((e) => e.source === "local").length,
      total: Object.keys(book).length,
    };
  }, [groups, book, models]);

  const results = useMemo(() => matches(book, query, 40), [book, query]);
  const resultCount = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return 0;
    let n = 0;
    for (const k of Object.keys(book)) if (k.toLowerCase().includes(q)) n++;
    return n;
  }, [book, query]);

  const dirtyKeys = Object.keys(drafts).filter((k) => isDirty(drafts[k], book[k], book));

  const edit = (pattern: string) => setDrafts((d) => ({ ...d, [pattern]: draftFrom(book[pattern], book) }));
  const setDraft = (pattern: string, v: Draft) => setDrafts((d) => ({ ...d, [pattern]: v }));
  const cancel = (pattern: string) => {
    setDrafts((d) => {
      const n = { ...d };
      delete n[pattern];
      return n;
    });
    setExtra((x) => x.filter((k) => k !== pattern));
  };

  const saveOne = async (pattern: string, refresh = true): Promise<boolean> => {
    const d = drafts[pattern];
    if (!d) return false;
    const err = validate(pattern, d, book);
    if (err) {
      toast.error(`无法保存 ${pattern}`, err);
      return false;
    }
    setSaving((s) => ({ ...s, [pattern]: true }));
    try {
      const r = await api<{ updated: number }>("pricing", toUpdate(pattern, d));
      toast.success(`已保存 ${pattern}`, `已按新单价重算 ${fmtInt(r.updated)} 轮历史费用。`);
      cancel(pattern);
      if (refresh) invalidateAll();
      return true;
    } catch (e) {
      toast.error(`保存 ${pattern} 失败`, (e as ApiError).message);
      return false;
    } finally {
      setSaving((s) => {
        const n = { ...s };
        delete n[pattern];
        return n;
      });
    }
  };

  const saveAll = async () => {
    setBulk(true);
    let ok = 0;
    for (const k of dirtyKeys) if (await saveOne(k, false)) ok++;
    setBulk(false);
    if (ok) invalidateAll();
  };

  const discardAll = () => {
    setDrafts({});
    setExtra([]);
  };

  const runRecalc = async () => {
    setRecalc(true);
    try {
      const r = await api<{ updated: number }>("recalculate", {});
      toast.success("历史费用已重算", `共重算 ${fmtInt(r.updated)} 轮，所有页面数据已刷新。`);
      invalidateAll();
    } catch (e) {
      toast.error("重算失败", (e as ApiError).message);
    } finally {
      setRecalc(false);
    }
  };

  const addOverride = (pattern: string) => {
    const name = pattern.trim();
    if (!name) return;
    if (!drafts[name]) edit(name);
    const inGroups = [...groups.byTool.values()].some((items) => items.some((x) => x.pattern === name)) || groups.local.includes(name);
    if (!inGroups && !extra.includes(name)) setExtra((x) => [name, ...x]);
    setNewName("");
    requestAnimationFrame(() => document.getElementById("price-local")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  const row = (x: Item) => (
    <PriceRow
      readonly={!editable}
      key={x.pattern}
      pattern={x.pattern}
      book={book}
      usage={x.usage}
      draft={drafts[x.pattern]}
      saving={!!saving[x.pattern]}
      onEdit={() => edit(x.pattern)}
      onDraft={(v) => setDraft(x.pattern, v)}
      onCancel={() => cancel(x.pattern)}
      onSave={() => void saveOne(x.pattern)}
    />
  );

  const loading = !p.data;

  return (
    <>
      <PageHeader
        title="定价管理"
        eyebrow={
          <>
            <Tags size={13} /> 单价单位：美元 / 百万 Token
          </>
        }
        meta={<DataMeta fetchedAt={p.fetchedAt} fetching={p.fetching} onRefresh={() => void p.reload()} />}
        actions={
          editable ? (
            <button type="button" class="btn" onClick={() => void runRecalc()} disabled={recalc || loading} title="按当前价格库重新计算全站全部历史事件的 API 等价费用">
              {recalc ? <Spinner size={14} /> : <Calculator size={14} />}
              {recalc ? "重算中…" : "重算历史费用"}
            </button>
          ) : undefined
        }
      />

      {p.data && !editable && (
        <div class="mb-4 flex items-start gap-2.5 rounded-xl border border-line bg-surface-2 px-4 py-3 text-[12.5px] leading-relaxed text-ink-2">
          <Lock size={14} class="mt-0.5 flex-none text-ink-3" />
          <span>全局基准定价由管理员统一维护，所有成员的等效美金都按同一份价格计算，排行榜因此可比。这里只读展示你用过的模型及其单价。</span>
        </div>
      )}

      {!p.data && p.error ? (
        <div class="card">
          <ErrorState error={p.error} onRetry={() => void p.reload()} />
        </div>
      ) : (
        <>
          <div class="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4">
            {(
              [
                ["已用模型", stats.used, <BadgeDollarSign size={14} />, "出现在用量记录中的模型"],
                ["待定价", stats.unpriced, <TriangleExclamationPoint size={14} />, "有 Token 但价格库无法解析"],
                ["本地覆盖", stats.local, <Pencil size={14} />, "优先于 LiteLLM 价格库"],
                ["价格库条目", stats.total, <Database size={14} />, "LiteLLM 每日自动同步"],
              ] as const
            ).map(([k, v, icon, hint]) => (
              <div class="card p-4">
                <div class="flex items-center gap-1.5 text-[12.5px] font-medium text-ink-2">
                  <span class={k === "待定价" && v > 0 ? "text-warn" : "text-ink-3"}>{icon}</span>
                  {k}
                </div>
                {loading ? (
                  <Skeleton class="mt-2 h-7 w-16" />
                ) : (
                  <div class={`mt-1.5 text-[24px] leading-tight font-semibold tracking-tight ${k === "待定价" && v > 0 ? "text-warn" : ""}`}>{fmtInt(v)}</div>
                )}
                <div class="mt-0.5 text-[11.5px] text-ink-3">{hint}</div>
              </div>
            ))}
          </div>

          {TOOLS.map((t) => {
            const items = groups.byTool.get(t) ?? [];
            if (!loading && det.ready && items.length === 0) return null;
            return (
              <div class="card mt-4 overflow-hidden">
                <GroupHeader
                  icon={<BrandTile tool={t} size={32} />}
                  title={TOOL_META[t].name}
                  sub={loading || !det.data[TOOLS.indexOf(t)] ? "加载中…" : `${TOOL_META[t].vendor} · ${items.length} 个模型`}
                />
                <ColumnHead />
                {loading || !det.data[TOOLS.indexOf(t)] ? (
                  <div class="space-y-3 px-5 py-4">
                    <Skeleton class="h-8 w-full" />
                    <Skeleton class="h-8 w-full" />
                  </div>
                ) : (
                  items.map(row)
                )}
              </div>
            );
          })}

          {(groups.byTool.get("other")?.length ?? 0) > 0 && (
            <div class="card mt-4 overflow-hidden">
              <GroupHeader icon={<span class="brand-tile" style={{ width: 32, height: 32, borderRadius: 10, "--brand": "var(--ink-3)" }}><Tags size={16} /></span>} title="其他模型" />
              <ColumnHead />
              {groups.byTool.get("other")!.map(row)}
            </div>
          )}

          <div id="price-local" class="card mt-4 scroll-mt-20 overflow-hidden">
            <GroupHeader
              icon={
                <span class="grid h-8 w-8 place-items-center rounded-[10px] border border-line bg-surface-2 text-ink-2">
                  <Pencil size={15} />
                </span>
              }
              title="本地覆盖 · 暂无用量"
              sub={editable ? "为尚未出现的模型提前定价，或建立别名" : "管理员为尚未出现的模型提前设置的价格"}
              aside={
                editable && <form
                  class="flex w-full items-center gap-2 sm:w-auto"
                  onSubmit={(e) => {
                    e.preventDefault();
                    addOverride(newName);
                  }}
                >
                  <input
                    class="field min-w-0 flex-1 font-mono text-[12.5px] sm:w-[240px]"
                    placeholder="新模型名称"
                    aria-label="新增覆盖的模型名称"
                    value={newName}
                    onInput={(e) => setNewName((e.target as HTMLInputElement).value)}
                  />
                  <button type="submit" class="btn btn-sm" disabled={!newName.trim()}>
                    <Plus size={13} /> 新增
                  </button>
                </form>
              }
            />
            <ColumnHead />
            {extra.map((k) => row({ pattern: k }))}
            {groups.local.map((k) => row({ pattern: k }))}
            {!loading && extra.length === 0 && groups.local.length === 0 && (
              <div class="px-5 py-6 text-center text-[12.5px] text-ink-3">暂无未使用的本地覆盖</div>
            )}
          </div>

          <div class="card mt-4 overflow-hidden">
            <GroupHeader
              icon={
                <span class="grid h-8 w-8 place-items-center rounded-[10px] border border-line bg-surface-2 text-ink-2">
                  <Database size={15} />
                </span>
              }
              title="价格库检索"
              sub={`在 ${fmtInt(stats.total)} 条价格中查找${editable ? "，可直接建立本地覆盖" : ""}`}
              aside={
                <label class="relative w-full sm:w-[300px]">
                  <Search size={14} class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3" />
                  <input
                    type="search"
                    class="field w-full !pl-9 font-mono text-[12.5px]"
                    placeholder="例如 gpt-6 或 gemini/"
                    aria-label="检索价格库"
                    value={query}
                    onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
                  />
                </label>
              }
            />
            {query.trim() ? (
              results.length ? (
                <>
                  <ColumnHead />
                  {results.map((k) => row({ pattern: k }))}
                  <div class="border-t border-line px-5 py-2.5 text-[12px] text-ink-3">
                    匹配 {fmtInt(resultCount)} 条{resultCount > results.length ? `，显示最相关的 ${results.length} 条` : ""}
                  </div>
                </>
              ) : (
                <Empty compact icon={<Search size={19} strokeWidth={1.7} />} title="没有匹配的价格" desc="可以在上方「本地覆盖」中新增该模型并手动定价。" />
              )
            ) : (
              <div class="px-5 py-5 text-[12.5px] text-ink-3">输入关键字开始检索。未命中价格库的模型会显示为「待定价」，仅计入 Token。</div>
            )}
          </div>
        </>
      )}

      {dirtyKeys.length > 0 && (
        <div class="pointer-events-none fixed inset-x-0 bottom-[84px] z-40 flex justify-center px-4 md:bottom-6">
          <div class="glass anim-pop pointer-events-auto flex items-center gap-3 rounded-2xl border border-line-2 py-2 pr-2 pl-4 shadow-pop">
            <span class="h-2 w-2 rounded-full" style={{ background: "var(--warn-fill)" }} />
            <span class="text-[13px] font-medium">{dirtyKeys.length} 项未保存的修改</span>
            <button type="button" class="btn btn-sm btn-ghost" onClick={discardAll} disabled={bulk}>
              <Undo2 size={13} /> 全部放弃
            </button>
            <button type="button" class="btn btn-sm btn-primary" onClick={() => void saveAll()} disabled={bulk}>
              {bulk ? <Spinner size={12} /> : <Save size={13} />}
              全部保存并重算
            </button>
          </div>
        </div>
      )}
    </>
  );
}
