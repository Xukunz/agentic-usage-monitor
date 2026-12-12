import { signal } from "@preact/signals";

/**
 * 直连（内网 / Tailscale，页面位于根路径 /）时由浏览器携带 Bearer 密钥；
 * 经反向代理子路径（如 /llm-monitor/）访问时由代理在认证后注入凭据，前端不发送密钥。
 * 所有请求都使用相对路径 ./api/…，不依赖部署前缀。
 */
export const GATEWAY = !/^\/(index\.html)?$/.test(location.pathname);

/** 直连模式下收到 401 时打开密钥对话框 */
export const authRequired = signal(false);

const KEY_NAME = "key";

export function getKey(): string {
  try {
    return sessionStorage.getItem(KEY_NAME) || "";
  } catch {
    return "";
  }
}

export function setKey(value: string) {
  try {
    sessionStorage.setItem(KEY_NAME, value);
  } catch {
    /* 隐私模式下忽略 */
  }
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (!GATEWAY) headers.Authorization = "Bearer " + getKey();
  const init: RequestInit = {
    headers,
    cache: "no-store",
    redirect: GATEWAY ? "manual" : "follow",
  };
  if (body !== undefined) {
    init.method = "POST";
    init.body = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  let res: Response;
  try {
    res = await fetch("./api/" + path, init);
  } catch {
    throw new ApiError("网络连接失败，请检查 Hub 是否在线", 0);
  }
  if (GATEWAY && (res.type === "opaqueredirect" || res.status === 401)) {
    // 统一登录会话过期：重新加载页面由网关跳转到登录页
    location.reload();
    throw new ApiError("登录已过期，正在重新登录", 401);
  }
  if (res.status === 401) {
    authRequired.value = true;
    throw new ApiError("需要访问密钥", 401);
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
    throw new ApiError(msg || `请求失败（HTTP ${res.status}）`, res.status);
  }
  return data as T;
}
