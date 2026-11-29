# Biground 个人分叉续接说明

本分支为 `fork/codex-biground-ver`，原名 `fork/agy-background-wake`，保存在个人远端 `https://github.com/biground/codex-host.git`。本地 worktree 目录仍叫 `agy-background-wake`，以保留已有构建脚本的目录约定。

## 源码与规则范围

上游基线为 `v0.30.0`（`d55bf50d37d390895c9f8f8d6d0364b5a5c3b2e5`）。

| 提交 | 定制能力 | v0.30.0 上游替代核查 |
| --- | --- | --- |
| `591f27886` | Antigravity 后台任务跟踪、自唤醒与断联恢复 | 上游 #1166 支持 prompt 内 wake 回放，cfef4336d 避免关闭 ACP 时取消原生后台任务。分叉保留 `task-*` 跟踪、日志追加、唤醒租期与悬空结果恢复。 |
| `759669cac` | 防委派早退 | 上游 #1096 覆盖前台及 steer 后的活动 Turn。脱离后台任务结清前仍需分叉维持委派状态，并延迟 `thread watch` 回调。 |
| `759669cac` | Web 和 Desktop《监听中》提示 | 上游无 `codexhost/thread/watching/{read,updated}` 通知与双端提示。 |
| `8ed3af617` | 侧栏轻量推导与标题缓存 | 上游 #1187 已吸收共享 `deriveThreadForest()`；分叉保留 `deriveThreadStructure()` 与 `threadReferenceOf()` 的缓存。 |
| `add99eb6c` | 共享 Host 持久化调度器 | 上游由 Desktop 执行官方 `localAutomations`。独立共享 Host 的调度、重启补发与冷态 Thread 恢复留在分叉。 |
| `627e05e51`（远端原提交） | `codexhostAccess` 次级远程访问权限策略扩展点与 `plugins/web-scoped-access` 独立 Web 扩展 | v0.30.0 的 Web packaging API 可直接复用；插件只生成到独立 staging 目录，手动安装与校验，不随 app 自动启用。 |

远端 `53c5b3d6a` 的 scoped-access 与鉴权修复已归拢到 `42bd6a030`。断联探测补丁由 `01b54dff3` 补齐。

换机维护所需的规则随本分支保存：

- [仓库协作规则](../../AGENTS.md)及仓库原有的 `.agents/skills/`：代码目录、包边界、验证与贡献要求。
- [工作区规则](workspace-AGENTS.md)：主分支保持纯净、活跃分叉注册表、升级重放步骤、验证命令与上游替代判定条件。这里保存的是父级工作区规则，表内路径以父级工作区为基准。
- [用户全局规则快照](global-AGENTS.md)：用户级协作、模型路由、备份和 Git 约定。该快照含旧机项目路径与工具路径，新机器按实际目录调整；放在本目录不会自动替换新机器的用户级配置。
- 仓库 `.agents/skills/` 中补存 `ponytail`、`grill-me`、`codexhost-delegation`、`test-driven-development`、`systematic-debugging`、`verification-before-completion`、`humanizer-zh` 及现存支持文件。它们用于保持上述规则引用的流程可读取。
- [构建与应用脚本](build-and-apply-agy-background-wake.mjs)：恢复到父级 `.work/` 后使用，安装记录中的分支名已同步为 `fork/codex-biground-ver`；同时校验 `node plugins/web-scoped-access/build.mjs`，把可手动安装的预构建扩展放到父级 `.work/staging/web-scoped-access/`，不复制进 `app/`、不自动启用。
- [规则文件校验清单](rules-manifest.json)：记录上述规则、技能与脚本共 15 份文件的大小、保存文件 SHA-256 与原始源文件 SHA-256。文件按 UTF-8 无 BOM、LF 换行和一个末尾换行保存。原始源文件哈希保留采集时的记录。

本分叉维护上表所列的定制能力。认证文件、私钥、真实会话、依赖目录、运行日志、安装目录和本机备份未打包；新机器需自行登录与安装依赖。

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

恢复后的布局为：

```text
<工作区>/
  AGENTS.md
  .work/
    build-and-apply-agy-background-wake.mjs
  agy-background-wake/
    AGENTS.md
    .agents/skills/
    docs/local-fork/
    packages/
    apps/
```

父级规则中 `codex-host/` 指的是原先独立的上游 checkout；仅维护本分叉时，直接使用 `agy-background-wake/AGENTS.md` 阅读同一套仓库约束即可。需要独立检查上游源码时，可另建 `codex-host/` checkout；不要将定制提交写入其 `main`。

新会话从 `agy-background-wake/` 开始，先读取根 `AGENTS.md` 和本说明。用户全局规则需要成为新机器的全局默认时，先备份并合并新机器已有的 `~/.codex/AGENTS.md`，再按实际路径迁移快照内容。

## Host 持久化定时任务

`codexhost thread schedule` 由独立共享 Host 执行。会话内默认使用当前 Thread，本机终端需显式指定 `--thread`。共享 Host 到点会向原 Thread 发送一条新 Turn 消息，已释放的外部会话按原生 Session ID 恢复。计划保存在 `CODEXHOST_DATA_DIR/schedules/`（默认 `~/.codexhost/schedules/`），因此更换安装产物或重启 Host 后仍能加载。

```powershell
codexhost thread schedule add --thread <id> --delay 15m --message "检查构建结果"
codexhost thread schedule add --thread <id> --cron '0 9 * * MON-FRI' --tz Asia/Shanghai --message-file ./task.txt
codexhost thread schedule list --thread <id> --format text
codexhost thread schedule get <schedule-id> --thread <id>
codexhost thread schedule cancel <schedule-id> --thread <id>
```

默认 `fire-once` 会在恢复后把累计到期点合并成一次补发。使用 `--misfire skip` 可跳过迟到超过 30 秒的触发。忙碌或等待用户交互时，计划保留待投递状态并退避重试。成功计数以 Host 获得 Turn ID 为准。一次性计划在发送结果未知时标记失败。多轮 Cron 跳过结果未知的执行并继续下个周期，连续三次未知时停止。可用 `get` 核对原因，再查看 Thread 历史中的 `[codexhost schedule]` 与执行 ID。

Antigravity 原生 `/schedule` 仍由 agy 管理。将已有原生任务迁入 Host 时，先取消原任务，再创建新计划。

调度 CLI 与运行时代码随 `host-runtime.mjs` 构建，Antigravity 命令提示随 `plugins/antigravity/plugin.mjs` 构建。隔离验收使用独立的 Host 数据目录、Codex home、用户目录和监听端口。

## 构建、检查与应用

使用 `package.json` 声明支持的 Node.js 版本及 `packageManager` 中的 npm 版本。安装锁定依赖并构建：

```powershell
Set-Location agy-background-wake
npm.cmd ci
npm.cmd run build:typescript
npm.cmd run build:renderer
node --import tsx apps/web-ui/scripts/build.ts
npm.cmd run typecheck
npm.cmd run lint
node plugins/web-scoped-access/build.mjs
node --import tsx --test packages/web-server/test/ch-watching.test.ts packages/web-server/test/access-policy.test.ts packages/web-server/test/scoped-access-plugin.test.ts packages/web-server/test/push.test.ts packages/web-server/test/workspace-file-actions.test.ts packages/web-server/test/remote-peer-workspace-files.test.ts packages/web-server/test/relay-authenticated-access.test.ts apps/web-ui/packages/client/ui-workspace/test/thread-tree.test.ts apps/web-ui/packages/client/ui-workspace/test/sidebar-window.test.ts
npx.cmd vitest run --config tests/vitest.config.js packages/host-runtime/test/thread-schedule-time.test.ts packages/host-runtime/test/thread-schedule-store.test.ts packages/host-runtime/test/thread-scheduler.test.ts packages/host-runtime/test/thread-schedule-routes.test.ts packages/host-runtime/test/app-server-host.schedule.test.ts packages/shared-contracts/test/thread-schedules.test.ts packages/adapters/antigravity/test/background-tasks.test.ts packages/harness-broker/test/validation-background.test.ts packages/host-runtime/test/app-server-host.watching.test.ts packages/renderer-extension/test/renderer-watching.test.ts apps/web-ui/packages/client/ui-codexhost/test/session-watching.test.ts apps/web-ui/packages/client/ui-chat/test/transcript-virtualization.test.ts apps/web-ui/packages/client/ui-chat/test/chat-scroll.test.ts tests/release/host-bundle.test.mjs
Set-Location ..
node .work/build-and-apply-agy-background-wake.mjs --stage-only
node .work/staging/agy-background-wake-app/host-runtime.mjs --codexhost-delegation-cli thread schedule --help
Get-ChildItem .work/staging/web-scoped-access/lib/index.js, .work/staging/web-scoped-access/lib/client.js
```

脚本构建 Windows x64 的 `app/` 覆盖产物，并在 `.work/staging/web-scoped-access/` 生成可供 Web 界面手动安装/校验的独立扩展包；该扩展不进入 `app/`、不自动启用。安装时先将全局 `@codexhost/cli` 和配套平台包升级到 `v0.30.0`，再应用同版本的分叉资源。`v0.30.0` 的 npm 发布包包含新增的 Windows 截图助手，以及与 Host 配套的 Launcher、Desktop shell 和 Updater。混用 `0.27.0` 原生程序会缺少 managed window 及更新请求处理能力。默认安装路径来自旧机器，应用前必须将 `CODEXHOST_LIVE_APP_DIR` 设置为新机器核对过的 CodexHost `app` 绝对路径。先按工作区规则备份原始安装目录并记录 SHA-256，再在 Host 没有在途任务时应用：

```powershell
# 将下列示例替换为已经核对的真实安装目录。
$env:CODEXHOST_LIVE_APP_DIR = 'D:/actual/codexhost/app'
node .work/build-and-apply-agy-background-wake.mjs --apply-only
```

`--stage-only` 只准备产物；`--apply-only` 会替换安装资源并校验 SHA-256，不创建原版备份，也不会自动重启 Host。应用后按需重启 Host 并重开 Desktop、刷新 Web。macOS、Linux 或非 x64 目标需先适配脚本的平台与资源检查，不能直接沿用此安装步骤。

后续升级遵循[工作区规则](workspace-AGENTS.md)：先检查上游是否同时覆盖后台任务跟踪、防委派早退、双端监听提示、侧栏优化和独立共享 Host 调度；仍有缺项时在独立分叉重放，并完成注册表要求的构建、检查和定向测试后再应用。相同基线仅改分支名和续接文档时无需重放源码。
