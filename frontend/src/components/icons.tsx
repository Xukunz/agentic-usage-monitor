import { Server } from "lucide-preact";
import { useId } from "preact/hooks";
import { TOOL_META } from "../lib/tools";
import type { Tool } from "../lib/types";
import { BRAND_PATHS } from "./brand-paths";

interface GlyphProps {
  name: keyof typeof BRAND_PATHS | string;
  size?: number;
  class?: string;
  title?: string;
}

/** 单色品牌字形，颜色取 currentColor */
export function Glyph({ name, size = 16, class: cls, title }: GlyphProps) {
  const p = BRAND_PATHS[name];
  if (!p) return null;
  return (
    <svg
      width={size}
      height={size}
      viewBox={p.viewBox}
      fill="currentColor"
      class={cls}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      style={{ flex: "none" }}
    >
      {title && <title>{title}</title>}
      {p.d.map((d) => (
        <path d={d} fill-rule={p.evenodd ? "evenodd" : undefined} clip-rule={p.evenodd ? "evenodd" : undefined} />
      ))}
    </svg>
  );
}

/** 工具品牌图标（品牌色） */
export function BrandIcon({ tool, size = 16, class: cls }: { tool: Tool; size?: number; class?: string }) {
  const m = TOOL_META[tool];
  return (
    <span class={cls} style={{ color: m.color, display: "inline-flex" }}>
      <Glyph name={m.icon} size={size} />
    </span>
  );
}

/** 带品牌色底座的图标（卡片标题、切换器、抽屉） */
export function BrandTile({
  tool,
  size = 32,
  radius,
  class: cls = "",
}: {
  tool: Tool;
  size?: number;
  radius?: number;
  class?: string;
}) {
  const m = TOOL_META[tool];
  return (
    <span
      class={`brand-tile ${cls}`}
      style={{
        "--brand": m.color,
        width: size,
        height: size,
        borderRadius: radius ?? Math.round(size * 0.3),
      }}
      title={m.name}
    >
      <Glyph name={m.icon} size={Math.round(size * 0.56)} />
    </span>
  );
}

function WindowsGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style={{ flex: "none" }}>
      <path d="M3 3h8.4v8.4H3zM12.6 3H21v8.4h-8.4zM3 12.6h8.4V21H3zM12.6 12.6H21V21h-8.4z" />
    </svg>
  );
}

export function osKind(os: string | null | undefined): "windows" | "linux" | "mac" | "unknown" {
  const v = (os || "").toLowerCase();
  if (v.startsWith("win")) return "windows";
  if (v.includes("linux")) return "linux";
  if (v.includes("darwin") || v.includes("mac")) return "mac";
  return "unknown";
}

/** 节点系统图标：Windows 徽标 / Linux 企鹅 / Apple */
export function OsIcon({ os, size = 14, class: cls = "" }: { os: string | null | undefined; size?: number; class?: string }) {
  const kind = osKind(os);
  const label = kind === "windows" ? "Windows" : kind === "linux" ? "Linux" : kind === "mac" ? "macOS" : "未知系统";
  return (
    <span class={`inline-flex text-ink-2 ${cls}`} title={label} aria-label={label} role="img">
      {kind === "windows" ? (
        <WindowsGlyph size={size} />
      ) : kind === "linux" ? (
        <Glyph name="linux" size={size} />
      ) : kind === "mac" ? (
        <Glyph name="apple" size={size} />
      ) : (
        <Server size={size} strokeWidth={1.8} />
      )}
    </span>
  );
}

/** 「刻度」标志：刻度尺 + 读数指针 */
export function LogoMark({ size = 28 }: { size?: number }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" style={{ flex: "none" }}>
      <defs>
        <linearGradient id={`lb${id}`} x1="16" y1="0" x2="16" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="#2A303D" />
          <stop offset="1" stop-color="#0E1117" />
        </linearGradient>
        <linearGradient id={`lh${id}`} x1="16" y1="24" x2="16" y2="7" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="#10A37F" />
          <stop offset="1" stop-color="#7DF0D2" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill={`url(#lb${id})`} />
      <rect x="0.5" y="0.5" width="31" height="31" rx="8.5" fill="none" stroke="#fff" stroke-opacity="0.13" />
      <g stroke="#fff" stroke-linecap="round" stroke-width="2.2">
        <path d="M7.5 24v-3.5" stroke-opacity="0.38" />
        <path d="M11.75 24v-6.5" stroke-opacity="0.62" />
        <path d="M20.25 24v-6.5" stroke-opacity="0.62" />
        <path d="M24.5 24v-3.5" stroke-opacity="0.38" />
      </g>
      <path d="M16 24V8.5" stroke={`url(#lh${id})`} stroke-width="2.4" stroke-linecap="round" />
      <circle cx="16" cy="8.4" r="2.1" fill="#7DF0D2" />
    </svg>
  );
}
