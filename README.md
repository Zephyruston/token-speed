# token-speed

Claude Code 的 mod（plugin）：在输入框下方的提示行末尾显示当前 model 的 token 速度。

```text
首 7s · avg 124 · now 431
```

## 工作原理

- `首` — 当前这一步的首 token 延迟。等待第一个 token 时实时递增，token 到达后冻结为真实 TTFT。
- `avg` — 整个会话的生成速度：`Σ output tokens / Σ decode time`，按时长加权，慢 step 占的权重大。
- `now` — 最近 1 秒的流式速度，用字符数估算，并在每个 step 结束时用真实的 `usage.output_tokens` 校准；没有新 chunk 时衰减到 0，stop 时用该 step 的 `tps` 收口。

指标拼在 `PromptHint.tail` 上，所以不会 hook `StatusLine`（那个站点会把插件绘制截到最多 5 行，可能裁掉你自己的 `statusLine` 脚本），也不会用 `$.ui.status`（它固定带 `⚠ 插件名:` 前缀）。只统计主会话；子代理 step 透传不计入；`/clear`、resume、restart 会重置会话平均。

## 安装

终端会话内（Claude Code 里）：

```text
/plugin install token-speed --marketplace Zephyruston/token-speed
```

按 `y` 添加 marketplace，选 scope（`user` = 之后每个新会话自动加载）。

或在 shell 里：

```sh
claude plugin install token-speed --marketplace Zephyruston/token-speed
claude --plugin-dir <本目录路径>
```

## 目录结构

```text
.
├── .claude-plugin/
│   ├── plugin.json          # 插件 manifest
│   └── marketplace.json     # 仓库自身作为 marketplace
├── src/                     # 纯内核 + node:test
│   ├── metrics.ts
│   ├── format.ts
│   └── metrics.spec.ts
├── hooks/                   # 引擎加载的接线
│   ├── hooks.json
│   ├── register.tsx
│   ├── metrics.ts           # src/metrics.ts 的同步副本
│   └── format.ts            # src/format.ts 的同步副本
├── tests/register.test.ts   # claude plugin test
├── scripts/sync-mod.mjs     # 同步内核副本；可镜像到 dev-mods
├── AGENTS.md                # 指标口径、API 映射、已知差异
└── README.md
```

## 开发

```sh
npm test              # 内核，19 条
npm run validate      # marketplace + plugin
npm run test:plugin   # 引擎测试，4 条
npm run check         # 全部
npm run sync:mod      # 刷新 hooks/ 里的内核副本
```

引擎只允许插件 import 插件目录内的文件，所以 `src/` 是唯一源，`hooks/metrics.ts` 和 `hooks/format.ts` 是副本；改 `src/` 后必须跑 `npm run sync:mod`。开发时也可以直接 `claude --plugin-dir .`，或镜像到 dev-mods 让引擎热重载。

## 许可

MIT。见 [LICENSE](LICENSE)。