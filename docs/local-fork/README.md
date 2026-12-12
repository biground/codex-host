# Biground 个人分叉续接说明

本分支为 `fork/codex-biground-ver`，原名 `fork/agy-background-wake`，保存在个人远端 `https://github.com/biground/codex-host.git`。本地 worktree 目录仍叫 `agy-background-wake`，以保留已有构建脚本的目录约定。

## 源码与规则范围

上游基线为 `v0.43.1`（`291531f142d3f8281dd8bce4848b2f7234b0420b`）。原 `v0.30.0` 本地独有的共享 Host 持久化定时调度器（`add99eb6c`）经确认不随主分叉继续重放，保留在本机备份分支 `backup/codex-biground-ver-v0.30.0-with-scheduler` 存底。

| 提交说明 | 定制能力 | v0.43.1 上游替代核查 |
| --- | --- | --- |
| `feat(antigravity)` + `fix(antigravity)` + `fix(fork)` | Antigravity 后台 `task-*` 跟踪、流式日志追加、动态唤醒续租与悬空结果幂等恢复 | 上游已有 `hasBackgroundWork()` 与 `detachedToolCallIds: Map`，但无 `background-tasks.ts` 的 `task-*` 日志追加与悬空恢复，继续保留；已对齐 `v0.43.1` 的 `ActiveTurn` 回复游标与 `#runTurn` 签名。 |
| `feat(watch)` + `fix(fork)` | 防委派早退 & Web / Desktop《监听中》提示 | 上游 PR #2000 在 detached command 期间保持 wire status 为 `active`，但仍无 `codexhost/thread/watching/{read,updated}` 与双端《监听中》标识，继续保留并对齐 `renderComposerAgentControl(..., role, watching)` 签名。 |
| `perf(ui-conversation)` | `threadReferenceOf()` 标题归一化缓存 | 上游 `v0.43.1` 仍未缓存，继续保留。 |
| `feat(web)`（scoped-access）+ `fix(fork)` | `codexhostAccess` 次级远程访问权限策略扩展点与 `plugins/web-scoped-access` 独立 Web 扩展 | 上游无此扩展点；已适配 `v0.43.1` 的 `Lazy*` 组件、`StateVectorTracker`、`trust.isRelay(request)` 以及 `peer-port-forward-server.ts`（对 scoped key fail-closed 返回 403）。插件仅生成到独立 staging 目录，不自动启用。 |
| `fix(web-ui)`（composer focus） | 切回焦点、handoff 与 subagent 视图时保留 Composer 焦点与光标 | 上游 `v0.43.1` 未合入，继续保留。 |
| `fix(android)` + `feat(android)` + `feat(notifications)` + `fix(notifications)` | Android edge-to-edge 系统栏主题同步、原生任务通知（直连 + UnifiedPush）与屏蔽子代理通知设置 | 上游 `v0.43.1` 未合入，已适配 Relay v2 `createWebView` / `SessionClient` 与群聊 `roomId` 通知路由。 |
| `chore(fork)`（H.D.D. rebrand） | Android / Desktop / Web PWA 图标与名称定制（H.D.D. SYSTEM / H.D.D） | 个人品牌定制，已适配 `v0.43.1` `create_main_window` 与 `tauri.conf.json` 版本号。 |
| `feat(remote-peers)` + `fix(remote-peers)` | 远程 Peer 工作区右侧栏终端支持（含 DSH `/api/<method>` 路由改写） | 上游 `v0.43.1` 未合入，已复用上游 `ProxyHttpConnectAgent` 并结合 Relay v2 `scopeTerminalStoragePrefix`。 |

换机维护所需的规则随本分支保存：

- [仓库协作规则](../../AGENTS.md)及仓库原有的 `.agents/skills/`：代码目录、包边界、验证与贡献要求。
- [工作区规则](workspace-AGENTS.md)：主分支保持纯净、活跃分叉注册表、升级重放步骤、验证命令与上游替代判定条件。这里保存的是父级工作区规则，表内路径以父级工作区为基准。
- [用户全局规则快照](global-AGENTS.md)：用户级协作、模型路由、备份和 Git 约定。该快照含旧机项目路径与工具路径，新机器按实际目录调整；放在本目录不会自动替换新机器的用户级配置。
- 仓库 `.agents/skills/` 中补存 `ponytail`、`grill-me`、`codexhost-delegation`、`test-driven-development`、`systematic-debugging`、`verification-before-completion`、`humanizer-zh` 及现存支持文件。它们用于保持上述规则引用的流程可读取。
- [构建与应用脚本](build-and-apply-agy-background-wake.mjs)：恢复到父级 `.work/` 后使用，已同步 `v0.43.1` 新增的 `desktop-mcp-client.mjs` 产物检查与复制，同时把可手动安装的预构建 `web-scoped-access` 扩展放到父级 `.work/staging/web-scoped-access/`（不复制进 `app/`、不自动启用）。
- [规则文件校验清单](rules-manifest.json)：记录上述规则、技能与脚本共 15 份文件的大小与 SHA-256。文件按 UTF-8 无 BOM、LF 换行和一个末尾换行保存。

## 在另一台机器恢复

以下 PowerShell 命令在一个新建的空工作区中执行。保留 `agy-background-wake` 目录名，脚本便能沿用现有目录约定：

```powershell
git clone --branch fork/codex-biground-ver --single-branch https://github.com/biground/codex-host.git agy-background-wake
git -C agy-background-wake remote rename origin fork
git -C agy-background-wake remote add origin https://github.com/BytePioneer-AI/codex-host.git
git -C agy-background-wake fetch origin --tags

New-Item -ItemType Directory -Path .work -Force | Out-Null
Copy-Item -LiteralPath agy-background-wake/docs/local-fork/workspace-AGENTS.md -Destination AGENTS.md
Copy-Item -LiteralPath agy-background-wake/docs/local-fork/build-and-apply-agy-background-wake.mjs -Destination .work/build-and-apply-agy-background-wake.mjs
```

## 构建、检查与应用

使用 `package.json` 声明支持的 Node.js 版本。安装锁定依赖并构建检查：

```powershell
Set-Location agy-background-wake
npm.cmd ci
npm.cmd run build:typescript
npm.cmd run build:renderer
node --max-old-space-size=4096 --import tsx apps/web-ui/scripts/build.ts
npm.cmd run typecheck
npm.cmd run lint
node plugins/web-scoped-access/build.mjs
node --import tsx --test packages/web-server/test/ch-watching.test.ts packages/web-server/test/access-policy.test.ts packages/web-server/test/scoped-access-plugin.test.ts packages/web-server/test/push.test.ts packages/web-server/test/workspace-file-actions.test.ts packages/web-server/test/remote-peer-workspace-files.test.ts packages/web-server/test/remote-peer-terminals.test.ts packages/web-server/test/peer-port-forward*.test.ts packages/web-server/test/relay-authenticated-access.test.ts apps/web-ui/packages/client/ui-workspace/test/thread-tree.test.ts apps/web-ui/packages/client/ui-workspace/test/sidebar-window.test.ts
npx.cmd vitest run --config tests/vitest.config.js packages/adapters/antigravity/test/background-tasks.test.ts packages/harness-broker/test/validation-background.test.ts packages/host-runtime/test/app-server-host.watching.test.ts packages/renderer-extension/test/renderer-watching.test.ts apps/web-ui/packages/client/ui-codexhost/test/session-watching.test.ts apps/web-ui/packages/client/ui-conversation/test/composer-focus-cursor.test.ts apps/web-ui/packages/client/ui-conversation/test/pending-draft.test.ts apps/web-ui/packages/client/ui-conversation/test/view-binding.test.ts apps/web-ui/packages/client/ui-subagent/test/subagent-sidebar-guard.test.ts tests/release/host-bundle.test.mjs
Set-Location ..
node .work/build-and-apply-agy-background-wake.mjs --stage-only
Get-ChildItem .work/staging/web-scoped-access/lib/index.js, .work/staging/web-scoped-access/lib/client.js
```

安装时先将全局 `@codexhost/cli` 升级到 `v0.43.1`（Windows 上若旧服务在运行需先确认空闲并 `codexhost stop` 释放原生 exe 锁），按工作区规则备份原版 `app/` 并记录 SHA-256，再执行覆盖并按需恢复服务：

```powershell
$env:CODEXHOST_LIVE_APP_DIR = 'C:\nvm4w\nodejs\node_modules\@codexhost\cli\node_modules\@codexhost\cli-win32-x64\app'
node .work/build-and-apply-agy-background-wake.mjs --apply-only
codexhost host ensure
codexhost web --background
codexhost status
```
