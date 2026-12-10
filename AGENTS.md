# Repository Guidelines

## 项目结构与模块组织

本仓库根目录就是一个 Claude Code 插件（`token-speed`）：在输入框提示行末尾追加 `首 7s · avg 124 · now 431`。

- `src/` —— 纯内核，不 import `claude-code`，可直接用 `node --test` 运行。
- `hooks/` —— 引擎加载的接线；`register.tsx` 实现 `turn.step` 与 `PromptHint`，`metrics.ts`、`format.ts` 是 `src/` 的同步副本。
- `tests/` —— `claude plugin test` 的接线测试。
- `.claude-plugin/` —— `plugin.json`、`marketplace.json`；`types/` 由引擎生成且已忽略。
- `scripts/sync-mod.mjs` —— 刷新副本，可附带镜像到 dev-mods。

引擎只允许插件 import 自身目录内的文件，因此 `src/` 是唯一源，改完必须运行 `npm run sync:mod`。

## 构建、测试与开发命令

```sh
npm test              # 内核测试，node:test，19 条
npm run validate      # claude plugin validate .
npm run test:plugin   # claude plugin test .，4 条
npm run check         # 以上全部
npm run sync:mod      # 刷新 hooks/ 副本
claude --plugin-dir . # 本地加载插件调试
```

## 编码风格与命名

- 2 空格缩进、单引号、不写分号；ESM（`"type": "module"`），Node >= 22.6。
- 变量/函数 `camelCase`，类 `PascalCase`，模块级常量 `UPPER_SNAKE_CASE`。
- 时间统一用单调毫秒（`performance.now()`），不要混用 `Date.now()`。
- 注释用英文，解释「为什么」而非复述代码；对外 API 写 JSDoc。

## 测试规范

- 内核用例放 `src/*.spec.ts`（`.spec` 后缀可避开插件的测试扫描），用 `node:test` + `node:assert`。
- 引擎接线用例放 `tests/*.test.ts`，使用 `claude-code/testing` 的 `mock.clock`、`$.turn.step`、`$.ui.mount`。
- 新增指标口径或 chunk 映射时，内核与接线各补一条用例；提交前跑 `npm run check`。

## 提交与 PR 规范

- 提交信息使用英文 Conventional Commits：`feat: add live rate window`、`fix: keep ttft on abort`、`docs: update metrics table`。
- PR 描述写清动机、改动范围与实际执行的命令；涉及 `src/` 的改动注明已运行 `sync:mod`。
- UI 改动附终端输出或截图；关联相关 issue。

## 安全与配置

- `.claude/settings.json` 保存本地 provider 凭据，已在 `.gitignore`，禁止提交。
- 不要 hook `StatusLine`，也不要使用 `$.ui.status`；指标只写 `PromptHint.tail`，避免截断用户自己的状态行。
