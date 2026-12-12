# 第三方声明

本项目自身以 MIT 许可证发布（见 [LICENSE](LICENSE)）。构建产物 `static/main.js`、`static/style.css` 中打包或内联了下列第三方作品，它们分别遵循各自的许可证。

| 作品 | 用途 | 许可证 | 版权 |
|---|---|---|---|
| [Preact](https://github.com/preactjs/preact) | 界面运行时 | MIT | Copyright (c) 2015-present Jason Miller |
| [@preact/signals](https://github.com/preactjs/signals) | 状态管理 | MIT | Copyright (c) 2022-present Preact Team |
| [Lucide](https://github.com/lucide-icons/lucide)（lucide-preact） | 界面图标 | ISC | Copyright (c) Lucide Icons and Contributors |
| [Feather](https://github.com/feathericons/feather)（部分 Lucide 图标源自该项目） | 界面图标 | MIT | Copyright (c) 2013-present Cole Bemis |
| [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss) | 样式构建（生成的 CSS 含其基础样式） | MIT | Copyright (c) Tailwind Labs, Inc. |
| [Inter](https://github.com/rsms/inter)（经 @fontsource-variable/inter 子集化后内联） | 界面字体 | SIL Open Font License 1.1 | Copyright 2016 The Inter Project Authors |
| [@lobehub/icons-static-svg](https://github.com/lobehub/lobe-icons) | 工具品牌图标路径（`frontend/src/components/brand-paths.ts`） | MIT | Copyright (c) LobeHub |
| [Simple Icons](https://github.com/simple-icons/simple-icons) | Linux / Apple 系统图标路径 | CC0 1.0 | — |

Inter 字体的完整许可证随源码附在 [frontend/src/assets/LICENSE-Inter.txt](frontend/src/assets/LICENSE-Inter.txt)。字体文件经过子集化（只保留界面用到的拉丁字符、数字与符号），未使用保留字体名称。

Python 依赖（FastAPI、Uvicorn、chinese-calendar、tzlocal、tzdata、zstandard 等）在运行时由 pip 安装，不随仓库分发，许可证见各自项目。定价基准数据在运行时从 [LiteLLM](https://github.com/BerriAI/litellm) 公开的价格表下载。

## 商标

OpenAI、Codex、ChatGPT、Anthropic、Claude、DeepSeek、Google、Gemini、Antigravity 等名称与标志归各自所有者所有。本项目仅用这些名称和图标标识对应工具的用量数据，与上述公司没有关联，也未获其认可。

## MIT 许可证全文（适用于上表标注 MIT 的作品）

```
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## ISC 许可证全文（适用于 Lucide）

```
Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```
