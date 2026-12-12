import { signal, type Signal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { api, authRequired } from "./api";
import { hubDate, ingestNodes, timezone } from "./store";

interface Entry<T> {
  data?: T;
  error?: Error;
  fetchedAt: number;
  inflight?: Promise<void>;
}

const entries = new Map<string, Signal<Entry<unknown>>>();
/** 递增即令所有已挂载查询立即重取（保存定价、订阅日之后） */
export const invalidation = signal(0);

function entry<T>(key: string): Signal<Entry<T>> {
  let e = entries.get(key);
  if (!e) {
    e = signal<Entry<unknown>>({ fetchedAt: 0 });
    entries.set(key, e);
  }
  return e as Signal<Entry<T>>;
}

function absorb(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const d = data as { nodes?: never; server_time?: string; timezone?: string; date?: string };
  ingestNodes(d.nodes, d.server_time);
  if (typeof d.timezone === "string") timezone.value = d.timezone;
  if (typeof d.date === "string") hubDate.value = d.date;
}

export function fetchKey<T>(key: string): Promise<void> {
  const e = entry<T>(key);
  const cur = e.peek();
  if (cur.inflight) return cur.inflight;
  const p = api<T>(key)
    .then((data) => {
      absorb(data);
      e.value = { data, fetchedAt: Date.now() };
    })
    .catch((error: Error) => {
      e.value = { ...e.peek(), error, inflight: undefined, fetchedAt: Date.now() };
    });
  e.value = { ...cur, inflight: p };
  return p;
}

export function peekData<T>(key: string): T | undefined {
  return entries.get(key)?.peek().data as T | undefined;
}

/** 数据已变化：标记全部过期，并让挂载中的查询重取 */
export function invalidateAll() {
  for (const e of entries.values()) e.value = { ...e.peek(), fetchedAt: 0 };
  invalidation.value++;
}

export interface QueryState<T> {
  data: T | undefined;
  /** 当前展示的是上一个筛选条件的数据（新数据加载中） */
  stale: boolean;
  error: Error | undefined;
  loading: boolean;
  fetching: boolean;
  fetchedAt: number;
  reload: () => Promise<void>;
}

/**
 * 轻量查询：同 key 共享缓存；切换 key 时保留上一份数据（降低透明度展示），
 * 避免骨架屏闪烁；可选定时刷新（页面隐藏或密钥对话框打开时暂停）。
 */
export function useApi<T>(
  key: string | null,
  opts: { refreshMs?: number; staleMs?: number } = {},
): QueryState<T> {
  const e = key ? entry<T>(key) : null;
  const value = e?.value;
  const last = useRef<T | undefined>(undefined);
  const inv = invalidation.value;
  const { refreshMs, staleMs = 20_000 } = opts;

  useEffect(() => {
    if (!key) return;
    const cur = entry<T>(key).peek();
    if (cur.data === undefined || Date.now() - cur.fetchedAt > staleMs) void fetchKey<T>(key);
    if (!refreshMs) return;
    const id = window.setInterval(() => {
      if (!document.hidden && !authRequired.peek()) void fetchKey<T>(key);
    }, refreshMs);
    const onVisible = () => {
      if (!document.hidden && Date.now() - entry<T>(key).peek().fetchedAt > refreshMs)
        void fetchKey<T>(key);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key, refreshMs, staleMs, inv]);

  if (value?.data !== undefined) last.current = value.data;
  const data = value?.data ?? last.current;
  return {
    data,
    stale: value?.data === undefined && last.current !== undefined,
    error: value?.data === undefined ? value?.error : undefined,
    loading: data === undefined && !value?.error,
    fetching: !!value?.inflight,
    fetchedAt: value?.fetchedAt ?? 0,
    reload: () => (key ? fetchKey<T>(key) : Promise.resolve()),
  };
}

/** 并行加载多个 key（例如四家工具详情） */
export function useApis<T>(keys: string[], opts: { refreshMs?: number } = {}) {
  const states = keys.map((k) => entry<T>(k).value);
  const last = useRef<(T | undefined)[]>([]);
  const inv = invalidation.value;
  const joined = keys.join("|");
  useEffect(() => {
    for (const k of keys) {
      const cur = entry<T>(k).peek();
      if (cur.data === undefined || Date.now() - cur.fetchedAt > 20_000) void fetchKey<T>(k);
    }
    if (!opts.refreshMs) return;
    const id = window.setInterval(() => {
      if (document.hidden || authRequired.peek()) return;
      for (const k of keys) void fetchKey<T>(k);
    }, opts.refreshMs);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joined, opts.refreshMs, inv]);
  states.forEach((s, i) => {
    if (s.data !== undefined) last.current[i] = s.data;
  });
  return {
    data: states.map((s, i) => s.data ?? last.current[i]),
    stale: states.some((s, i) => s.data === undefined && last.current[i] !== undefined),
    ready: states.every((s, i) => s.data !== undefined || last.current[i] !== undefined || !!s.error),
    errors: states.map((s) => s.error),
  };
}
