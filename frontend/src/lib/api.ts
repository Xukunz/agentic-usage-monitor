import { signal } from "@preact/signals";
import type { MeResponse, User } from "./types";

/**
 * 登录凭据是 Hub 下发的 HttpOnly 会话 Cookie，前端不接触任何密钥。
 * 所有请求都使用相对路径 ./api/…，不依赖部署前缀（直连根路径或经网关子路径都可以）。
 * 每个请求都带 X-Requested-With，Hub 据此拒绝其他站点借用 Cookie 发起的写请求。
 */

/** 当前登录用户：undefined 为正在确认，null 为未登录 */
export const session = signal<User | null | undefined>(undefined);
/** 管理员仍在使用自动生成的初始密码 */
export const initialPassword = signal(false);

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

type Method = "GET" | "POST" | "DELETE";

export async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { "X-Requested-With": "kedu" };
  const init: RequestInit = { method, headers, cache: "no-store", credentials: "same-origin" };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  let res: Response;
  try {
    res = await fetch("./api/" + path, init);
  } catch {
    throw new ApiError("网络连接失败，请检查 Hub 是否在线", 0);
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    if (!res.ok) throw new ApiError(`请求失败（HTTP ${res.status}）`, res.status);
    throw new ApiError("响应解析失败", res.status);
  }
  if (!res.ok) {
    const detail = (data as { detail?: unknown })?.detail;
    // FastAPI 校验错误为 [{loc, msg, …}] 数组
    const msg =
      typeof detail === "string"
        ? detail
        : Array.isArray(detail)
          ? detail.map((d) => (d as { msg?: string })?.msg).filter(Boolean).join("；")
          : "";
    // 会话失效（过期、在别处改了密码）：回到登录页
    if (res.status === 401 && !path.startsWith("auth/")) session.value = null;
    throw new ApiError(msg || (res.status === 401 ? "请先登录" : `请求失败（HTTP ${res.status}）`), res.status);
  }
  return data as T;
}

/** GET；带 body 时为 POST */
export function api<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(body === undefined ? "GET" : "POST", path, body);
}

export function del<T>(path: string): Promise<T> {
  return request<T>("DELETE", path);
}

/** 读取当前登录状态；未登录时 session 为 null */
export async function loadSession(): Promise<void> {
  try {
    const me = await api<MeResponse>("auth/me");
    initialPassword.value = me.initial_password;
    session.value = me.user;
  } catch (ex) {
    // 网络故障时也进入登录页，登录页会给出具体错误
    if ((ex as ApiError).status !== 401) console.warn(ex);
    session.value = null;
  }
}

export async function logout(): Promise<void> {
  try {
    await api("auth/logout", {});
  } finally {
    // 清空所有缓存数据，回到干净的登录页
    location.hash = "";
    location.reload();
  }
}
