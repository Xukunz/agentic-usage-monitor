import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import preact from "@preact/preset-vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";

/**
 * 公网反向代理按白名单只放行子路径首页、main.js、style.css 与既有 API 路径，
 * 其它任何静态文件都会被拒绝。构建结束后在这里强制检查产物：
 *   1. 输出目录只能有 index.html / main.js / style.css；
 *   2. index.html 只用相对路径引用资源，并附带内容哈希防止浏览器缓存旧版本；
 *   3. main.js 中不允许出现以根路径开头的 API 地址。
 */
const ALLOWED = ["index.html", "main.js", "style.css"];

function gatewaySafe(): Plugin {
  let outDir = "";
  return {
    name: "kedu-gateway-safe",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const files = readdirSync(outDir).sort();
      const extra = files.filter((f) => !ALLOWED.includes(f));
      const missing = ALLOWED.filter((f) => !files.includes(f));
      if (extra.length || missing.length)
        throw new Error(
          `产物不符合网关白名单：多余 ${extra.join(", ") || "无"}；缺少 ${missing.join(", ") || "无"}`,
        );
      const js = readFileSync(join(outDir, "main.js"));
      const css = readFileSync(join(outDir, "style.css"));
      const code = js.toString("utf8");
      if (/["'`]\/api\//.test(code))
        throw new Error("main.js 含根路径 /api/ 请求，子路径反代下会 404");
      const hash = createHash("sha256").update(js).update(css).digest("hex").slice(0, 10);
      let html = readFileSync(join(outDir, "index.html"), "utf8");
      html = html
        .replace(
          /<script\b[^>]*\bsrc="\.\/main\.js"[^>]*><\/script>/,
          `<script type="module" data-cfasync="false" src="./main.js?v=${hash}"></script>`,
        )
        .replace(
          /<link\b[^>]*\bhref="\.\/style\.css"[^>]*>/,
          `<link rel="stylesheet" href="./style.css?v=${hash}">`,
        );
      if (!html.includes(`./main.js?v=${hash}`) || !html.includes(`./style.css?v=${hash}`))
        throw new Error("index.html 资源引用改写失败");
      if (/\s(?:src|href)="\/(?!\/)/.test(html))
        throw new Error("index.html 含根路径资源引用");
      writeFileSync(join(outDir, "index.html"), html);
      this.info?.(`gateway-safe: ${ALLOWED.join(" + ")} · v=${hash}`);
    },
  };
}

// 本地开发：npm run dev 时把 ./api 代理到 Hub（默认 hub.py 的本机地址），密钥只从环境变量读取。
const hub = process.env.KEDU_HUB || "http://127.0.0.1:18765";
const key = process.env.KEDU_API_KEY || "";

export default defineConfig({
  base: "./",
  plugins: [preact(), tailwindcss(), gatewaySafe()],
  build: {
    outDir: process.env.KEDU_OUT || "../static",
    emptyOutDir: true,
    target: "es2020",
    cssCodeSplit: false,
    modulePreload: false,
    assetsInlineLimit: 100_000, // 字体内联进 style.css，不额外产生文件
    reportCompressedSize: true,
    rollupOptions: {
      output: {
        entryFileNames: "main.js",
        chunkFileNames: "main-[name].js",
        assetFileNames: (info) =>
          (info.names ?? []).some((n) => n.endsWith(".css")) ? "style.css" : "[name][extname]",
        inlineDynamicImports: true,
      },
    },
  },
  server: {
    port: 5178,
    proxy: {
      "/api": {
        target: hub,
        changeOrigin: true,
        headers: key ? { Authorization: `Bearer ${key}` } : {},
      },
    },
  },
});
