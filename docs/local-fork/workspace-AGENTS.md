# CodexHost 本地工作区与定制 Fork 分支协作规则

## 工作区定位

本目录承载 [BytePioneer-AI/codex-host](https://github.com/BytePioneer-AI/codex-host) 的本地上游仓库（`codex-host/`）、独立定制 Fork 分支工作树（worktrees）以及配套界面扩展与远程接入配置。

`codex-host/` 内部的代码结构、包边界（如 Adapter 与 `host-runtime` 解耦）及测试命令以仓库自带的 [codex-host/AGENTS.md](./codex-host/AGENTS.md) 为准；**分支管理与随上游更新重放定制内容的规则以本文件为最高准则**。

---

## 核心分支管理与更新重放规则（必守）

1. **主分支保持纯净**
   - 上游 `main` 分支及官方发布标签（如 `v0.30.0`）仅同步上游代码，**禁止将个人定制功能或私有补丁直接合入本地 `main`**。
   - 所有针对未获上游原生解决问题的定制修复，必须放在独立的 `fork/<功能名>`（或对应独立分支）及其专属同级 Git worktree 目录中维护，并在下方「活跃定制 Fork 分支注册表」登记。

2. **更新 / 升级 CodexHost 时的标准处理流程**
   每当用户通过会话更新 `codexhost`（包括拉取上游最新 `main`/Release Tag，或升级本机 `@codexhost/cli` / Desktop / Web 运行环境）时，执行代理必须逐一核查下方**「活跃定制 Fork 分支注册表」**中的全部分支，严格按以下三步闭环：

   - **第一步：核查上游主分支是否已原生修复同一问题**
     - 拉取最新 `origin`（`git -C codex-host fetch origin --tags`），对照注册表中该分支的「上游替代判定条件」，检查新主分支/新版本源码是否已经原生解决了相同问题（含关键边界条件）。
     - **若主分支已修复相同问题**：**不再重放**该定制分支，将其从「活跃定制 Fork 分支注册表」移入「已由上游覆盖归档」，在 [README.md](./README.md) 记录覆盖该问题的上游版本或提交号，直接使用上游原生实现。

   - **第二步：重放定制 Fork 分支到新主分支/新版本基线（上游未修复时）**
     - **若主分支尚未修复**：在该定制分支对应的独立 worktree 中，将其 `rebase`（或基于新目标 tag / `origin/main` 重新 cherry-pick 对齐）到最新上游基线上。
     - 解决潜在冲突后，必须完整跑通该分支登记的构建、类型检查、边界 Lint 与定向测试，严禁未经编译测试直接替换产物。

   - **第三步：备份原版产物并同步应用到本机运行环境**
     - 将本机新版本原始产物备份至 `.work/backups/<日期-版本-分支名>/` 并记录 SHA-256。
     - 将定制分支重放构建出的产物（例如 `packages/host-runtime/dist/plugins/antigravity/plugin.mjs` 等）应用到本机安装路径；若当前共享 Host 有在途任务运行，先准备好构建产物与切换脚本，待用户审核后在空闲时切换。应用前确认 npm 包装与原生平台包的版本和 staging 的上游基线一致。最后同步更新 [README.md](./README.md) 中的当前基线版本与校验哈希。

---

## 活跃定制 Fork 分支注册表

### Host 持久化调度

`fork/codex-biground-ver` 另包含共享 Host 持久化调度。运行时代码、CLI 和契约编入 `host-runtime.mjs`，Antigravity 提示编入 `plugins/antigravity/plugin.mjs`，计划位于数据目录的 `schedules/` 下。重放后验证调度时间、存储与恢复、CLI 与鉴权、共享 Host 冷态投递，以及发布 Host bundle 的 `thread schedule --help`。只有上游具备共享 Host 级持久化、外部 Thread 冷态恢复、重启补发及结果未知时防重复提交，才可替代这项定制。


| 分支名 | Worktree 目录 | 当前上游基线 | 解决的问题与核心机制 | 涉及包与产物路径 | 必跑验证命令 | 上游替代判定条件（满足即退役本分支） |
| --- | --- | --- | --- | --- | --- | --- |
| `fork/codex-biground-ver` | [./agy-background-wake/](./agy-background-wake/) | `v0.30.0` `d55bf50d37d390895c9f8f8d6d0364b5a5c3b2e5`（后台任务 `591f27886`、监听 `759669cac`、侧栏 `8ed3af617`、调度 `add99eb6c`） | 1) 跟踪 Antigravity (`agy`) 超 10s 自动脱离后台 `task-*` 与一次性 `schedule`，流式追加日志、`hasBackgroundWork()` 防 30 分钟 `idleRelease` 误杀、动态唤醒续租及悬空结果幂等唤醒恢复；<br/>2) 保持前景发消息不阻塞，但令委派子会话在仍有后台脱离任务或自治唤醒时维持 `running`，防 `thread watch` 提前回调；<br/>3) 新增 `codexhost/thread/watching/{read,updated}`，在 Web（侧栏行、悬停卡、会话内状态条，兼容桌面与手机窄屏）及 Desktop（侧栏行与底部 Composer 胶囊，原生 Codex 与外部 Harness 均生效）实时展示《监听中》标识；<br/>4) 侧栏会话树剩余性能优化增量：上游 PR #1187（`f2db68be5`）已原生吸收单次共享 `deriveThreadForest()` 与 `pinOrderSource` 复用，本分叉保留轻量化 `deriveThreadStructure()` 推导及 `threadReferenceOf()` 标题归一化缓存。 | 源码：`packages/adapters/antigravity`、`packages/shared-contracts`、`packages/harness-adapter`、`packages/harness-broker`、`packages/host-runtime`、`packages/session-runtime`、`packages/web-server`、`apps/web-ui`、`packages/renderer-extension`<br/>一键构建与本机替换：`node .work/build-and-apply-agy-background-wake.mjs --stage-only`（应用后的校验记录：`.work/agy-background-wake-install.json`）<br/>原版全量备份：`.work/backups/20261126-v0.27.0-fork-codex-biground-ver/` | `npm.cmd run build:typescript`<br/>`npm.cmd run build:renderer`<br/>`npm.cmd run typecheck`<br/>`npm.cmd run lint`<br/>`node --import tsx --test packages/web-server/test/ch-watching.test.ts apps/web-ui/packages/client/ui-workspace/test/thread-tree.test.ts apps/web-ui/packages/client/ui-workspace/test/sidebar-window.test.ts`<br/>`npx.cmd vitest run --config tests/vitest.config.js packages/adapters/antigravity/test/background-tasks.test.ts packages/host-runtime/test/app-server-host.watching.test.ts packages/renderer-extension/test/renderer-watching.test.ts apps/web-ui/packages/client/ui-codexhost/test/session-watching.test.ts` | 上游（可结合跟踪 [#1120](https://github.com/BytePioneer-AI/codex-host/issues/1120) 修复进展）同时原生具备：① `antigravity` 后台 `task-*` 跟踪与自唤醒/断联恢复；② 子会话后台脱离任务未结清前不提前将委派标为 `completed` 触发 `thread watch`；③ Web 与 Desktop 双端人工可见的监听/后台等待状态提示；④ 侧栏共享单次 `deriveThreadForest()`（已由 PR #1187 吸收）与 `deriveThreadStructure()` / 标题归一化缓存；⑤ 独立共享 Host 持久化调度与冷态恢复。缺一则继续 rebase 重放本分支。 |

*(注：目录内其他历史专题开发分支如 `web-harness-subagents/`、`fork-model-inheritance/`、`native-provider-switch/` 的背景与本机启用状态详见 [README.md](./README.md)，升级覆盖相关模块时同样参照 `README.md` 备份记录核对。)*

---

## 已由上游覆盖归档

*(暂无；后续若有活跃 Fork 分支的问题被上游主分支原生修复，移入此处留档备查。)*
