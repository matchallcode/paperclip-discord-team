# 上游复用清单与兼容性台账

> **核验日期**：`2026-12-25`　｜　**默认基线**：`paperclipai/paperclip` **`v2026.1221.0`**（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）  
> **原则**：首选上游正式版本与原生配置（P0/P1），其次评估维护中的许可兼容社区与生态库（P2），再验证官方插件 SDK（P3），仅针对已复现、无法由 P0–P3 覆盖的缺口保留最小单写适配层（P4）。经 Codex Round 1、Round 2 与 Round 3 独立审查复盘，保持官方模块化 Discord SDK（`@discordjs/rest@2.6.3`、`@discordjs/ws@2.0.4`、`discord-api-types@0.38.55`）、原有 14 个 `src/*.ts` 文件边界与 10 张本地桥接表不变，在既有模块内完成跨模块收敛（抽离公共辅助并删除 5 处死代码，使 `src/outbound-sync.ts` 净减 `-48` LOC）与 R3-01..R3-11 闭环加固；严禁直接导入上游私有源码路径或读写 Paperclip 数据库。

---

## 第五轮源码变动

相对 d133e69，14 个源码文件共 20,034 行，新增 4,374、删除 2,212、净增 2,162 行。未新增运行时依赖或 SQLite 表。主要增长集中在审批证据、任务身份校验与委派迁移。后文旧版模块移除条件仍作参考，旧行号不代表当前行号。

| 文件 | 新增 | 删除 | 当前行数 |
|---|---:|---:|---:|
| `approval-workflow.ts` | 1390 | 1118 | 4188 |
| `cli.ts` | 235 | 66 | 1850 |
| `config.ts` | 0 | 0 | 607 |
| `coordinator-context.ts` | 1058 | 257 | 2221 |
| `coordinator.ts` | 1 | 0 | 177 |
| `discord-client.ts` | 50 | 44 | 1783 |
| `inbound-router.ts` | 173 | 188 | 1663 |
| `index.ts` | 0 | 0 | 12 |
| `muse-gate.ts` | 0 | 0 | 313 |
| `outbound-sync.ts` | 499 | 316 | 1473 |
| `paperclip-client.ts` | 194 | 73 | 1074 |
| `redaction.ts` | 0 | 5 | 277 |
| `store.ts` | 726 | 126 | 3429 |
| `types.ts` | 48 | 19 | 967 |

## 1. 已验证的上游版本、工具链与差异核对

| 目标仓库 / 组件 | 版本 / 分支 | 精确 Commit SHA | 日期与核对结论 |
| --- | --- | --- | --- |
| `paperclipai/paperclip`（最新正式版） | `v2026.1221.0` | `f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7` | Commit `2026-12-14`，npm `latest` 发布 `2026-12-22`；**本方案锁定基线** |
| `paperclipai/paperclip`（预发布 `beta`） | `2026.1224.0-beta.0` | `06e379fdf19e609369e43763a9fd44e4facc3ecf` | 对应即将发布的 `v2026.1227.0`（PR `#27157`）；另查 `nightly` / `canary` |
| `paperclipai/paperclip`（`master` HEAD） | `origin/master` | `78fe27f733e1589e2f87f66d3dc31685e55507d4` | `2026-12-25`（领先 `v2026.1221.0` 1,491 commits） |
| `paperclipai/paperclip-docs` | `origin/main` | `e93c1c5934f76049597f7feffbb6ce1d38879344` | `2026-12-24`（官方 API、连接器、Runner 与 Muse 文档基线） |
| `@paperclipai/plugin-sdk` | `1.0.0`（server `0.3.1`） | 随 `v2026.1221.0` 发布 | Alpha 运行时，官方文档明确提示跨版本可能破坏兼容 |

### 版本差异结论（`v2026.1221.0` vs `master` HEAD）
- **Discord 连接器目录（`server/src/services/chat-channels/discord/*`）**：`v2026.1221.0..HEAD` 仅改动 4 个文件（`+333/-9`），仅为稳态健康缓存性能（`#25585` / `678e381ee`）和关停租约集成测试。**零新增 Discord 功能，零多 Bot 同串路由改动，零 `#25170`/`#13591` 修复**。
- **核心契约一致性**：`server/src/services/issue-execution-policy.ts` 在 `v2026.1221.0` 与 `HEAD` 间差异为 0；`executionPolicy`（`DEFAULT_MAX_REVIEW_ROUNDS = 3`、`expectedExecutionStageId`）、`stale_reply_cursor`、`noSync`/`internal`、`tree-holds`、Plugin SDK 人类归属接口、Runner 与 Muse 路由均已包含在 `v2026.1221.0` 中。
- **上游工具链与 Discord 技术栈**：Node `>=24.11.0`（本次实测 `v24.24.0`）、`pnpm@9.15.4`（本机复现亦兼容 `pnpm@10.34.10`）、Vitest `5.0.3`、Drizzle `0.45.4`、`embedded-postgres@18.1.0-beta.16`（已打补丁）、`chat@4.39.0`、`@chat-adapter/discord@4.39.0`（`paperclip-discord-v6` 补丁）、`discord.js@14.27.0`、`@discordjs/rest@2.6.3`、`@discordjs/ws@1.2.3`（打补丁）、`discord-api-types@0.38.55`。官方 Discord 连接器采用 Gateway 模式（`chat-sdk-runtime.ts:1563` 中 HTTP Webhook 校验器明确返回 `false`）。
- **面向后续升级（`2026.1224.0-beta.0` / `v2026.1227.0`）的破坏性变更预警**：
  - Live-events WebSocket 禁止 `?token=` 查询参数并返回 HTTP 400（`#25153`/`#21648`），自定义 WS 客户端必须改用 `Authorization: Bearer`。
  - `low_trust_review` Agent 不再继承公司级连接，且仅允许创建私有任务（`#26992`/`#27067`）。
  - Paperclip Runner 正式退出实验状态（`#27017`）；Antigravity 增加缺授权登录报错（`#26725`）与 UI 接入向导（`#27075`）。

---

## 2. 上游官方 Discord 测试实测证据（离线、零跳过）

在独立临时克隆目录中，以 `embedded-postgres` 离线运行官方 Discord 单元与集成测试（不接触本机既有服务或真实 Discord 凭据；复现脚本见 [scripts/verify-upstream-baseline.sh](../scripts/verify-upstream-baseline.sh)）：

```bash
pnpm install --frozen-lockfile
node scripts/ensure-workspace-package-links.mjs && node scripts/ensure-plugin-build-deps.mjs
pnpm exec vitest run server/src/services/chat-discord*.test.ts
pnpm exec vitest run server/src/__tests__/chat-channels/discord-*.integration.test.ts
```

| 测试集 | 精确命令 | 结果 | 耗时 | 明细 |
| --- | --- | --- | --- | --- |
| **Discord 单元测试** | `pnpm exec vitest run server/src/services/chat-discord*.test.ts` | **8/8 套件，194/194 通过（0 跳过）** | `9.59s` | `chat-discord-adapter-patch` (74)、`chat-discord-native-command` (30)、`chat-discord-command-registration` (26)、`chat-discord-native-modal` (22)、`chat-discord-native-commands` (20)、`chat-discord-question-forms` (12)、`chat-discord` (6)、`chat-discord-modal-wire` (4) |
| **Discord 集成测试**（真实 `embedded-postgres`） | `pnpm exec vitest run server/src/__tests__/chat-channels/discord-*.integration.test.ts` | **5/5 套件，89/89 通过（0 跳过）** | `71.70s` | `discord-setup-and-commands` (43)、`discord-modals-and-publications` (19)、`discord-command-registration` (17)、`discord-gateway-lease` (7)、`discord-gateway-shutdown-lease` (3) |
| **合计** | 见上 | **13/13 套件，283/283 通过** | `81.29s` | 可复用夹具：`harness.ts`（`createChatChannelHarness`、`embedded-postgres`、`receiptBackedWakeup`）与 `providers.ts`（`FakeChatSdkRuntime`、`FakeEndpointRuntime`、`fakeDiscordFetch`、`makeThread`、`makeMessage`） |

> **诚实声明（未测边界）**：以上 283 条测试均为离线仿真通过。真实 Discord 4-Bot 权限位掩码 `309237763136`、真实移动端交互、真实 429 限流桶、多 Bot Gateway 到达乱序、macOS 锁屏/休眠/断网/冷重启、以及真实 Codex/Antigravity/Muse 凭据与额度均**尚未真机联调（UNTESTED LIVE）**。上游自身的 `doc/plans/chat-adapters/2026-09-06-discord-live-qualification-result.md` 亦仅实测过单 Bot。

---

## 3. Paperclip `v2026.1221.0` 核心契约核验总表

| 契约领域 | 已核验端点 / 字段 / 规则 | 文档依据（`paperclip-docs`） | 源码定位（`paperclip`） | 核验状态 | 缺口、陷阱与降级方案 |
| --- | --- | --- | --- | --- | --- |
| **鉴权与主体模型** | Board（`local_implicit`、Better Auth `session`、`cloud_tenant`、`board_key` `pcp_board_*` 支持 `companyId`/`lockedProfile`/`scopes`）vs Agent（需 `responsibleUserId` 的 Agent API Key 或 run 绑定本地 JWT）。非法 Agent Token 返回 `401`（绝不回退 `local_implicit`），Agent 子进程树剥离 `local_implicit`。 | `docs/reference/api/authentication.md` | `server/src/middleware/auth.ts:302-660` | **已核验** | 仅通过回环地址使用最小权限 `pcp_board_*` Key；严禁用管理员凭据冒充人类用户。 |
| **Discord → Paperclip 身份映射** | 原生表 `chat_external_principals`、`chat_identity_links`（`provider="discord"`）；端点 `GET /api/chat-endpoints/:endpointId/principals`、`POST .../link-intent`、`GET /api/chat-identity-links/preview`、`POST /api/chat-identity-links/confirm`、`DELETE .../link`。 | `docs/connectors/discord.md` | `packages/db/src/schema/chat_channels.ts:242-345`；`server/src/routes/chat-channels.ts:637-711`；`server/src/services/chat-channels/identity-links.ts:28-466` | **部分支持** | 1）Discord 缺少 Slack/Telegram/Teams 的串内自助配对回执（`identity-links.ts:63-70`），仅支持管理员发放确认链接；2）映射按 `endpointId` 隔离；3）受 **`#14819`** 影响，自托管 `/chat-identity/confirm?token=...` 会误跳转报错，需用已登录会话调用 `POST /api/chat-identity-links/confirm`。 |
| **Bot 代人类执行操作（禁止冒签）** | REST：`onBehalfOfUserId` 仅由服务端派生，Agent 传入返回 `422 issue_write_attribution_spoof_rejected`。Plugin SDK：`ctx.issues.createComment`（`issue.comments.create_human_attributed`）、`ctx.issues.respondInteraction`（`issue.interactions.respond`）、`ctx.approvals.decide`（`approvals.respond`）由宿主校验 `requireActiveHumanMember`。 | `docs/reference/api/issues.md`；`docs/reference/plugins/sdk.md` | `server/src/routes/issues.ts:16481-16493, 22162-22174`；`packages/shared/src/constants.ts:1611-1622`；`server/src/services/plugin-host-services.ts:2624-3010` | **受限已核验** | REST 无跨用户代签；Plugin SDK 宿主校验**不覆盖 `executionPolicy` 阶段审批**（`PATCH /api/issues/:id`）。审批阶段默认降级为安全跳转链接 + 人类本人凭据执行，绝不用 Bot/管理员 Token 代签。 |
| **创建未启动任务与安全启动** | `POST /api/companies/:companyId/issues` 显式传 `status: "backlog"`（未指派默认 `backlog`，已指派默认 `todo`）+ `idempotencyKey`（7 天留存于 `issue_create_idempotency_keys`，重放返回 `200` + `deduplicated: true`）。`backlog` 抑制分派唤醒。核对回读后用 `PATCH /api/issues/:id` 传 `{ status: "todo", expectedStatusVersion }` 原子推进（冲突返回 `409 issue_status_version_changed`）。 | `docs/reference/api/issues.md` | `packages/shared/src/validators/issue.ts:843-863, 996, 1134`；`server/src/routes/issues.ts:14300-14950, 16410-16443`；`server/src/services/issues.ts:387, 12419-12485, 13926-13950` | **已核验** | `/task` 必须先建 `backlog`（带 `idempotencyKey`），再 `GET` 回读 `executionPolicy`、`maxReviewRounds`、人类责任人及 `statusVersion`，全部核验通过后才 `PATCH` 推进到 `todo`；任一不符保持未启动并告警。 |
| **评论分页与游标** | `GET /api/issues/:id/comments?afterCommentId=<uuid>&order=asc&limit=100`（兼容 `after`；默认 `order="desc"`；`limit` 上限 `500`）。基于 `(createdAt, id)` 键集游标。 | `docs/reference/api/issues.md#comments` | `server/src/routes/issues.ts:19807-19852`；`server/src/services/issues.ts:369, 15682-15772` | **已核验（含 CTE 陷阱）** | **关键陷阱**：服务端通过 `comment_anchor` CTE 做 `innerJoin`，若 `afterCommentId` 非 UUID 或对应锚点被删，查询会**静默返回 `[]`**！适配层严格执行：① 连续正序分页（`order=asc, limit=100`）且每页与单调游标原子提交；② 独立末尾重扫绝不推进连续游标；③ 检测到锚点缺失且存在更新评论时从起点连续正序恢复。 |
| **评论作者、可见性（`noSync`）与撤回** | 服务端返回 `authorAgentId`、`authorUserId`、`authorType`、`onBehalfOfUserId`、`createdByRunId`、`noSync`、`kvLabels`、`schemaBlocks`、`deletedAt`、`deletedByType`。已发布评论**不支持编辑**（仅排队评论支持 `PATCH .../queued-comments/:id`）。`svc.listComments`（`services/issues.ts:15682-15787`）**不过滤**已删除行；`DELETE /api/issues/:id/comments/:commentId` 原地写入墓碑（`body: ""`、`kvLabels: {}`、`schemaBlocks: []`、`deletedAt: now`、`deletedBy*`），`redactIssueComment`（`issue-comment-enrichment.ts:272-286`）返回保留 `deletedAt != null` 的墓碑行。 | `docs/reference/api/issues.md#comments`；`docs/reference/api/headless-board.md` | `packages/db/src/schema/issue_comments.ts:19-55`；`server/src/routes/issues.ts:19945, 21541-21720`；`server/src/services/issues.ts:15682-15787, 15961-15977`；`server/src/routes/headless-channels-schemas.ts:802, 817` | **已核验（缺原生外发标记）** | `internal: true`（headless 路径）映射为 `noSync: true`，但标准 `addIssueCommentSchema` 无 `shareable` 字段，且原生 Discord 连接器未过滤 `noSync`。降级：适配层严格过滤 `noSync === true` 与 `deletedAt != null`，叠加项目白名单 + 服务端 `authorAgentId` 校验 + 显式 `[share]` 前缀，并在出站同步早退前与按钮点击前实时复查 `handoffCommentId` 与审查批准评论的 `deletedAt` 墓碑，一旦撤回立即原子清除 `reviewedHeadSha` 并作废开放审批挑战（R3-02）。 |
| **Headless 评论幂等与 `stale_reply_cursor`** | 标准路径 `POST /api/issues/:id/comments` 支持 `clientRequestId`（UUID）+ `reopen`/`resume`/`interrupt`；Headless 路径（带 `idempotencyKey`/`afterCommentId`/`internal` 等）支持 `idempotencyKey`（`200` 重放）、`afterCommentId`（冲突返回 **`409 stale_reply_cursor`** 附 `latestCommentId`）及 `internal`。 | `docs/reference/api/issues.md#headless-comment-fields` | `packages/shared/src/validators/issue.ts:1348-1365`；`server/src/routes/issues.ts:22066-22220`；`server/src/routes/headless-channels-schemas.ts:575-850` | **已核验（双路径分叉）** | **陷阱**：Headless 路径不执行 `reopen`/`resume`/`interrupt`/`schemaBlocks`；标准路径不支持 `stale_reply_cursor`。适配层人工追问使用 headless 路径处理 `idempotencyKey` + `409 stale_reply_cursor` 刷新重试。 |
| **子任务与祖先链** | `POST /api/companies/:companyId/issues`（`parentId`）或 `POST /api/issues/:id/children`（`createChildIssueSchema`）；`GET /api/issues/:id` 返回 `ancestors`；强校验同公司隔离（`404`）、委派环检查（`assertNoAgentDelegationCycle`）及 Agent 2 层深度压平（`parentAdjusted`）。子任务各自拥有独立 `assigneeAgentId` + `executionRunId` 锁并触发 `queueIssueAssignmentWakeup`。 | `docs/reference/api/issues.md#agent-task-depth-limit` | `packages/shared/src/validators/issue.ts:1036-1053`；`server/src/routes/issues.ts:14398-14693, 14957-15115`；`server/src/services/plugin-host-services.ts:2315-2410` | **已核验（Discord 无汇总）** | 原生 Discord 子任务不继承父串绑定（`issues.ts:1386,1806`）。适配层既用 `POST /api/issues/:id/children` 承载多参与者无覆写并行委派，也在汇入父串前二次校验同公司、同项目、完整 `ancestors` 链、最大深度、环检测与去重。 |
| **分派、唤醒、运行核验与多参与者委派（P1-04 精确核验）** | 评论中 `@mention` **仅作上下文，绝不唤醒 Agent**。显式唤醒端点 `POST /api/agents/:id/wakeup` 校验器 `wakeAgentSchema` 接受 `{ source, triggerDetail, reason, failedRunId, payload, idempotencyKey, forceFreshSession, debug }`——**顶层 `issueId` 会被 Zod 静默剥离，任务 ID 必须放在 `payload.issueId`**。接受与跳过均返回 **HTTP 202**：跳过返回 `{ status: "skipped", reason: "task_required" \| "wakeup_skipped" \| "execution_reconciliation_required" \| "issue_execution_deferred", message, issueId, executionRunId, executionAgentId }`；接受返回 `HeartbeatRun`（`{ id, status: "queued" \| "running", agentId, issueId }`）。真实运行核验通过 `GET /api/heartbeat-runs/:runId` 查询。对已有排队运行的根任务连续 `PATCH assigneeAgentId` 会以 `errorCode: "lock_released_on_reassignment"` 取消前者运行；同任务并发唤醒第二人返回 `202 skipped (issue_execution_deferred)`；多 Agent 并行须使用原生 `POST /api/issues/:id/children` 独立子任务委派。 | `docs/reference/api/issues.md#-mentions`；`docs/reference/adapters/paperclip-runner.md` | `packages/shared/src/validators/agent.ts:257-278`；`server/src/routes/agents.ts:1774-1853, 6459, 6664-6707, 7461-7478`；`server/src/services/heartbeat/queue.ts:4279-4344, 4827-4954`；`server/src/routes/issues.ts:14398-14693` | **已核验（Round 2 对齐）** | **严禁把 HTTP 202 `skipped` 当成已唤醒**，亦不可把 `requested`/`accepted`/`queued` 伪报为 `runningConfirmed`。适配层严格发送 `payload.issueId`，区分 `requested` / `assigned` / `accepted` / `skipped`（附 `skipReason`）/ `runningConfirmed` 五态；多参与者场景不覆写根任务 `assigneeAgentId`，遇 `issue_execution_deferred` 或 `task_required` 时自动委派至原生子任务并汇总回父串。 |
| **子树暂停、停止与恢复（`tree-holds`，P1-05 精确核验）** | Board 专属：`POST /api/issues/:id/tree-control/preview`、`POST /api/issues/:id/tree-holds`、`GET /api/issues/:id/tree-control/state`、`POST /api/issues/:id/tree-holds/:holdId/release`（`{ metadata: { wakeAgents: true } }`）、`POST /api/issues/:id/recovery-actions/confirm-run-stopped`。`GET .../tree-control/state` 返回 `{ activePauseHold: { holdId, issueId, rootIssueId, mode: "pause", isRoot, reason, releasePolicy } \| null }`（沿祖先链查找，`isRoot: false` 表示挂起在祖先 `rootIssueId` 上，解除须指向 `rootIssueId`）。`POST .../release` 返回 `{ ...hold, wakeFailures?: Array<{ issueId: string; message: string }> }`。 | `docs/reference/api/issues.md#task-pause-holds-and-resume` | `server/src/routes/issue-tree-control.ts:127-600`（重点 `:400-408, 449-592`）；`server/src/services/issue-tree-control.ts:43-51, 619-673`；`server/src/routes/issues.ts:11552-11740` | **已核验（Round 2 对齐）** | 1）`pause` 最多等待 `1000ms` 取消运行，须分列已请求 / 已确认停止 / 状态未知；2）暂停期间 Board 写评论返回 `409`，只读同步继续；3）`/resume` 须读取 `activePauseHold.holdId` 与 `rootIssueId`（覆盖外部/祖先暂停），若释放响应含 `wakeFailures`（兼容 `message`/`error`）则强制 `wokeAgents: false`，且 `runningConfirmed` 恒为 `false`（绝不把解除意图当已恢复运行）；4）遇 `409` 未核实运行指引人工执行 `confirm-run-stopped`。 |
| **Execution Policy 与 `maxReviewRounds=3`（A06，Round 4 精确核验）** | `executionPolicy: { mode, commentRequired: true, stages: [{ type: "review"\|"approval", approvalsNeeded: 1, participants }], maxReviewRounds: 3 }`。通过 `GET /api/issues/:id` 回读 `executionPolicy` 与精确 `executionState` 字段：`status`（`"idle"\|"pending"\|"changes_requested"\|"completed"`）、`currentStageId`、`currentStageAttemptId`（每轮待决阶段生成新 UUID）、`currentStageIndex`、`currentStageType`（`"review"\|"approval"`）、`currentParticipant`、`returnAssignee`、`reviewRequest`、**`completedStageIds: string[]`**（非 `completedStages`）、**`lastDecisionId: string \| null`**、**`lastDecisionOutcome: "approved"\|"changes_requested"\|null`**、`monitor`、`changesRequestedCount`。`issue_execution_decisions` 仅为数据库内部表（`routes/issues.ts:18150, 22664`），**无公开 HTTP `decisions` 查询端点**；HTTP 仅暴露 `executionState` 与普通 `issue_comments` 行（无 `decisionId` 列）。`#17503` 已合并防止非 Board 剥离阶段。 | `docs/guides/power/execution-policy.md` | `packages/shared/src/validators/issue.ts:505-680`（`executionState`: `622-635`）；`server/src/services/issue-execution-policy.ts:69, 357-450, 514-625, 795-950`；`server/src/routes/issues.ts:18118, 18150, 22536, 22664` | **已核验（含 3 项关键事实）** | 1）**第 3 次连续打回（`>= maxReviewRounds` 且有人类责任人）时，上游 `executionState.status` 保持为 `"pending"`（绝无 `"escalated"` 状态，也无 `escalatedToUserId` 字段！）**，`currentStageType` 保持 `"review"`，`currentParticipant` 切为 `{ type: "user", userId }`，`currentStageAttemptId` 生成新 UUID，`changesRequestedCount: 3`，`lastDecisionOutcome: "changes_requested"`；**回读时必须确保人类责任人非空**，否则静默回弹执行者；2）受 **`#22494`** 影响，Native Runner 审查者 `request_changes` 会报 `409`，需为审查者配置 `codex_local` legacy 模式；3）适配层 R3-03 在绑定 `reviewedHeadSha` 时拒绝 `lastDecisionOutcome === "changes_requested"`，在 `completedStageIds` 存在时核验前置 `review` 阶段已完成，并叠加正式批准评论证据校验（排除否定/推迟/未审闲聊）。 |
| **人类验收阶段（A07，Round 4 条件写入精确核验）与 `#25976`** | `PATCH /api/issues/:id` 条件保护精确区分两套参数：`expectedExecutionStageId` + `expectedExecutionStageAttemptId` 在路由加锁前（`routes/issues.ts:16562`）与事务 **`FOR UPDATE` 行锁内**（`services/issues.ts:13957`）双重强校验（冲突返 `409 execution_stage_changed` / `execution_stage_participant_mismatch`，非当前参与者或空评论返 `422`）；`expectedStatusVersion` **严格仅限纯状态 `backlog -> todo` 提升**（若与 `comment`、`expectedExecutionStageId` 或非 `"todo"` 状态组合提交，上游返回 **`422 expectedStatusVersion requires a status-only backlog-to-todo promotion`**）。 | `docs/guides/power/execution-policy.md`；`docs/reference/api/approvals.md` | `packages/shared/src/validators/issue.ts:1120-1155`；`server/src/services/issue-execution-policy.ts:703-736, 845-946`；`server/src/routes/issues.ts:16410-16443, 16559-16575`；`server/src/services/issues.ts:13586-13595, 13926-13965` | **存在关键缺口（`#25976`）** | 1）人类审批 `PATCH` 必须坚持携带 `expectedExecutionStageId` + `expectedExecutionStageAttemptId`（**严禁**混用 `expectedStatusVersion`），并在点击前实时重拉根任务全量正序评论以核验最新未删正式交接与正式审查批准仍与受审 SHA 一致（读取失败或分页截断即闭合拒绝 `live_evidence_unavailable`，R3-01/R3-02）；2）原生阶段不含候选提交 SHA 与 TTL，原生 Discord 排除了 `request_confirmation` 按钮（`chat-interaction-publications.ts:412-419`）；3）**`#25976` 导致人类在 Web UI 审批死锁**，适配层默认降级输出受认证 Paperclip 链接 + 人类个人凭据 `PATCH` 命令（绝不冒签）。 |
| **Plugin SDK（P3 路径评估）** | `@paperclipai/plugin-sdk` v1.0.0（Alpha），子进程 `fork` + JSON-RPC 2.0，提供 `ctx.db`/`ctx.state`/`ctx.secrets`/`ctx.jobs` 及 `issue.comment.created` 等提示事件。 | `docs/reference/plugins/sdk.md` | `packages/plugins/sdk/src/types.ts:1615-1670`；`server/src/services/plugin-host-services.ts:2161-3010` | **无法单独承接（5 项阻断）** | **5 项源码确认阻断**：1）`chat-channels/discord` 零插件钩子；2）`ctx.issues.create`/`update` 缺少 `executionPolicy`、`comment`、`expectedExecutionStageId`/`expectedStatusVersion`；3）`ctx.issues.listComments` 无分页参数（恒 `desc`）；4）`ctx.issues.createComment` 无 `idempotencyKey`/`stale_reply_cursor`/`internal`；5）无 `tree-holds` 客户端（仅 Agent 全局暂停）。 |
| **Paperclip Runner（Codex & Antigravity）** | Codex：`adapterType: "paperclip_runner"`，`provider: "codex"`，`codexPermissionMode: "never"`（固定 CLI `0.177.4`，免开 `enableNativeRunner`）；Antigravity：`provider: "acpx"`，`acpxAgent: "antigravity"`，显式 `model` 必填，`lifecycleMode: "per_turn"`（固定 `agy acp 1.5.19`，免开 `enableNativeRunner`）。 | `docs/reference/adapters/paperclip-runner.md`；`docs/reference/adapters/antigravity.md` | `server/src/services/native-runtime/provider-profile.ts:535-541, 635-720`；`agent-runner-selection.ts:382` | **已核验（含 `#27106`/`#22494`）** | Runner Agent 须通过 `paperclip_finish`/`paperclip_block` 汇报状态，直接 PATCH 返回 `409`（引发 `#22494`）；Antigravity 连接应用的 MCP 工具名受 **`#27106`** 50 字符限制；`enableAntigravitySwarm` 默认关闭（子 Shell 不受 Paperclip OS 沙箱约束）。 |
| **Meta Muse Personal Agent（A08）** | 实验性、未针对真实 `muse.ai` 联调、默认关闭。须同时满足：`authenticated` 模式 + 非 viewer 操作员 + 裸 HTTPS `PAPERCLIP_PUBLIC_URL` + **`enableMuse: true` 且 `enableNativeRunner: true`**。就绪门禁：`status === "ready" && receiverContactAt && verifiedReplyAt && credentialState === "active"`。费用 `usage/cost` 恒为 `null`。 | `docs/experimental/external-agents.md` | `server/src/routes/muse.ts:95`；`server/src/services/muse-setup.ts:18-22`；`server/src/modules/external-agents/muse.ts:380-465, 620-760`；`packages/shared/src/muse-protocol.ts` | **已核验（默认禁用）** | 仅检测接收器不足以放行，必须通过 `readiness_challenge` 后台真实回复。`POST .../revoke` 立即吊销 OAuth 与任务运行，但 **`externalStopConfirmed` 恒为 `false`**，必须由操作员独立登记 `POST .../attest-stop` 与 `POST .../attest-detector-cleanup`。 |

### 原生 Discord 连接器专项源码缺口（`server/src/services/chat-channels/discord/*`）

1. **多 App 重复注册斜杠命令**：每个启用的 Discord 端点都会自动注册全局 `/paperclip`（含 `status`/`new`/`close` 三子命令，`discord/commands.ts:95-248`），4 个应用在同服务器产生 4 套重复 `/paperclip`，且缺失 `/task`、`/pause`、`/resume`、`/note`，`/paperclip status` 缺少审查人、候选 SHA、游标、待处理项和 Runner 健康度。
2. **A01 / A10 / `#25170` 跨 Agent 与子任务静默丢弃**：`resolveChatOriginPublicationBindings`（`issues.ts:1386-1820`）硬性要求 `continuationKind = 'same_agent'`、全程 `agentId` 恒定且 `chatConversations.issueId === issueId`。Codex 在 Antigravity 发起的讨论串评论，或子任务完成回报，**原生路径永远不会发回 Discord**。
3. **A04 提及与未配对默认放宽**：`@chat-adapter/discord` 补丁在 `postMessage`/`editMessage` 遗漏了 `allowed_mentions: { parse: [] }`（`dist/index.js:2073-2206, 2479-2505`），正文 `<@UID>`/`<@&RID>` 仍会触发通知；且 Discord 端点默认 `allowUnlinkedPeople: true`（`endpoints.ts:436`）。
4. **A05 缺入站回补与长文改附件**：原生具备 `429 Retry-After` 与 `delivery_unknown` 隔离，但**零入站 Discord REST 历史回补**（断线期间人类串内追问无法自动补拉）、无 `delivery_unknown` 串历史自查/告警，且超过 2000 字时上传 `paperclip-response.md` 附件（`discord/publication-preparation.ts:22-119`），违背 `DESIGN.md` §3「首版不外发附件、长消息保序拆分」要求。
5. **A09 跨 Bot 碰撞与引用/角色泄漏**：`chat_deliveries`（`chat_channels.ts:449-456`）按 `(endpointId, providerEventId)` 去重而非全局 `(guildId, channelId, messageId)`——双提及 `@Codex @Antigravity` 会创建 **2 个重复任务**；空正文消息会被写成 `"Sent an empty message."`（`chat-channels.ts:2613`）；串内单独 `@Codex` 会唤醒所有绑定该串的 Bot（`requireAtMention` 被 Discord 端点拒绝，`endpoints.ts:518-520`）；`@chat-adapter/discord` 调用 `message.mentions.has(..., { ignoreEveryone: true })` 时漏掉 `ignoreRepliedUser: true` 和 `ignoreRoles: true`，导致引用回复和角色提及误触发。
6. **A11 缺管理 Bot 断线告警与单 Agent 唯一索引**：单端点断线虽可保留其自有发布队列，但不会由管理 Bot 向 Discord 告警，且 `chat_endpoints_agent_idx`（`chat_channels.ts:144`）非唯一索引。

### 3.2 固定版本 HTTP 契约与待验证项（Round 5）

固定版本为 `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）。相对该标签，`78fe27f73` 的 `server/src/routes/issues.ts` 增删 3,127/1,361 行、`server/src/routes/headless-channels-schemas.ts` 增删 16/2 行、`packages/shared/src/validators/issue.ts` 增删 204/1 行。第四轮对这些文件“无差异”的概括撤回。以下按固定标签核对，后文第 6 节行号与 LOC 保留为 Round 4 历史记录。

**独立复现**　在已有离线依赖、工作树干净的固定标签副本运行 `node scripts/verify-pinned-routes.mjs <上游副本路径>`。脚本复用上游测试夹具，临时生成两个测试文件，结束时清理临时目录。为兼容 Supertest 7.3.2，只移除临时副本中旧版 serverAddress 测试补丁，避免 URL 末尾出现 undefined。原上游工作树和业务路由不改。两项评论用例使用嵌入式 PostgreSQL 和上游 Headless 路由。一个子任务用例使用正式路由及上游模拟的创建、唤醒服务。实际结果为 3/3。子任务夹具还出现了外部对象同步告警（模拟数据库缺少 select），本次未验证该功能、真实 Agent 执行、受限 Board Key 或远端部署。

| # | 线协议 / 运行时路径 | 适配层当前行为 vs 上游 `v2026.1221.0` 真实契约 | 真实环境影响与当前状态 |
| --- | --- | --- | --- |
| **1** | **评论路由按身份与请求体分流** | `server/src/app.ts:823,1067` 将 Headless 挂在标准路由前面。`routes/headless-channels-schemas.ts:537–596` 成功解析目标后，非 `mcp_oauth` 请求可因 `labels`、`idempotencyKey`、`afterCommentId` 等进入 Headless；仍需通过身份和访问校验。 | 本地可信模式，携带标签和幂等键重放得到同一评论（201 → 200），过期游标返回 409、顶层 `code=stale_reply_cursor` 和 `details.latestCommentId`。仅带正文及 UUID `clientRequestId` 会进入下一路由，标准校验见 `validators/issue.ts:1332–1352`。实际部署应按身份验证，不能假定所有请求均丢失扩展字段。 |
| **2** | **创建与自动唤醒** | `validators/issue.ts:974–1051` 的常规建单支持 `idempotencyKey` 和 `kvLabels`，需持久化的别名避免依赖 `metadata`。`/children` 不提供相同保障。`routes/issues.ts:14398–14401,14554–14576` 没有转交该幂等头。 | 固定版本实测：携带 `Idempotency-Key` 的已指派 `todo` 子任务创建调用没有幂等键，路由触发一次 assignment 唤醒（`issues.ts:14669–14692`）。额外显式唤醒有重复执行风险。创建结果未知时应保留意图、核对关联证据，禁止盲重建。原有模拟服务会主动识别请求头，不能用它单独证明真实端点可去重。 |
| **3** | **Meta Muse 端点 `.strict()` 载荷校验与 `204 No Content`（默认禁用）**（`src/paperclip-client.ts:823-950` vs `routes/muse.ts:99-109`、`packages/shared/src/muse-invitations.ts:33-46`） | 上游 `POST .../muse-binding/revoke` 要求 `.strict()` `{ bindingId, generation, expectedRevision }` 并返回 **`204 No Content`**（客户端发送 `{ reason }`）；`POST .../attest-stop` 要求 `.strict()` `{ boundary: MuseStopBoundary (object), expectedRevision, workerStopped: true }`（客户端发送 `{ stopBoundary: string, expectedRevision, note }`）；`POST .../attest-detector-cleanup` 要求 `.strict()` `museDetectorCleanupAttestationSchema`（`bindingId, generation, expectedRevision, qualificationId, hookScript, detectorRemoved: true, observation: { ... }`；客户端发送 `{ observationSha256, expectedRevision, note }`）。 | **部分已加固，启用真实 Muse 前必须对齐写载荷**：Round 4 已修复 `getMuseBinding` 在 `{ binding: null }` 时返回 `null`（不再回落外层包装对象）及 `revokeMuseBinding`/`attestMuseStop`/`attestMuseDetectorCleanup` 遇到 `204 No Content`/空体不抛 `TypeError`。但 **Muse 在本方案中默认关闭（`muse.enabled: false`）**，上述 3 个 `.strict()` 写载荷在真实 Paperclip 上会触发 `400/422`，**真机启用 Muse 前必须先对齐上游 `.strict()` 载荷结构**。 |
| **4** | **Tree-Control 与 `executionState` 仿真替身漂移**（`tests/helpers/fake-paperclip.ts` vs `issue-tree-control.ts:413`、`issue-execution-policy.ts:514-625`） | 上游 `GET /api/issues/:id/tree-control/state` **仅返回 `{ activePauseHold }`**（不含 `executionBlocker` 或 `runnerHealth`；`executionBlocker` 位于 `GET /api/issues/:id`，`release` 冲突返 `409 { error }` 无 `uncertainRunIds[]`）；`POST /api/issues/:id/tree-holds` 返回 `{ hold, preview }`；上游 3 轮打回升级保持 `executionState.status === "pending"`、`currentStageType === "review"` 并提供 `completedStageIds`/`lastDecisionId`/`lastDecisionOutcome`（无 `status: "escalated"` 或 `escalatedToUserId`）。 | **已文档化并兼容真实形态**：`src/paperclip-client.ts` 已兼容 `{ hold, preview }` 与 `{ activePauseHold }` 映射，Round 4 已在 `src/types.ts`、`src/coordinator-context.ts` 与 `src/outbound-sync.ts` 接入真实上游 `completedStageIds`/`lastDecisionId`/`lastDecisionOutcome` 校验；真机联调 `/status` 展示 `executionBlocker` 时须以 `GET /api/issues/:id` 为准。 |
| **5** | **Discord 运行时交互回调 `401` 与稳态轮询自愈**（`src/discord-client.ts:736, 1035`、`src/cli.ts:1270-1305`） | 此前 `respondToInteraction` 未屏蔽过期交互令牌 `401`、`verifyBotIdentity` 会在 Gateway `READY` 前误置 `online`、且 `BotSupervisor.runPollTick()` 未触发未完成入站/建单恢复。 | **Round 4 已修复闭环**：`respondToInteraction` 设置 `treat401AsBotAuthFailure: false`（与 `editOriginalInteractionResponse` 的 `auth: false` 一致，防止过期交互回调 `401` 误隔离管理 Bot）；`verifyBotIdentity` 对已降级 Bot 保持非 `online` 直至新会话确认 `READY`/`RESUMED`；`BotSupervisor.runPollTick()` 在管理 Bot 健康时自动调用 `recoverPendingTaskCreations()` 与 `recoverIncompleteInboundEvents()`。 |

---

## 4. 上游 Issue 与 PR 追踪台账（核验日 `2026-12-25`）

| 分类 | 编号 | 类型 | 当前状态 | 是否进入 `v2026.1221.0` / `HEAD` | 影响与本方案缓解策略 |
| --- | --- | --- | --- | --- | --- |
| **Discord / 多阶段委派** | [`#25170`](https://github.com/paperclipai/paperclip/issues/25170) | Issue | **OPEN** | 均未修复（0 关联 PR） | 多阶段委派后 Discord 丢失最终完成回复（A01）。由 P4 适配层基于公开 Comments API 连续正序分页轮询 + 子任务祖先链校验统一补齐。 |
| **Discord / 子任务回报** | [`#13591`](https://github.com/paperclipai/paperclip/issues/13591) | Issue | **OPEN** | 均未修复 | `#25170` 前驱报告，证实 `issue_children_completed`/`issue_blockers_resolved` 不会触发原生 Discord 发布。 |
| **Execution Policy（A06 阻断）** | [`#22494`](https://github.com/paperclipai/paperclip/issues/22494)（关联 `#22556`/`#20264`/`#20373`） | Issue + PR | **OPEN**（仅终态批准 `#20373` 已合入） | `request_changes` 与非终态批准仍未修复 | Native `paperclip_runner` 审查者调 `PATCH {status:"in_progress", comment}` 触发 `409 native_run_status_reported_by_finish`！**缓解**：审查者 Agent 改用 `codex_local` + `runner: "legacy"`（见 [paperclip-agents.example.json](../configs/paperclip-agents.example.json)）。 |
| **Execution Policy（A07 阻断）** | [`#25976`](https://github.com/paperclipai/paperclip/issues/25976)（关联 `#26243`/`#15496`/`#15396`） | Issue + PR | **OPEN** | 未修复 | 人类作为 `executionPolicy` `approval` 阶段 `currentParticipant` 在 Web UI **操作死锁**（无按钮、改状态缺评论报 `422`、发评论缺 assignee 报 `422`）。**缓解**：A07 审批卡片由轮询自动触发并同步给出 Paperclip 页面链接与已认证人类 `PATCH /api/issues/:id` CLI/API 命令（携带 `expectedExecutionStageId` 与 `expectedExecutionStageAttemptId`）。 |
| **身份映射（自托管）** | [`#14819`](https://github.com/paperclipai/paperclip/issues/14819) / [`#17753`](https://github.com/paperclipai/paperclip/pull/17753) | Issue + PR | **OPEN** | 未修复 | 自托管 `/chat-identity/confirm?token=...` 误跳转 `/CHAT-IDENTITY/apps`（"Organization not found"）。**缓解**：登录浏览器/会话后直调 `POST /api/chat-identity-links/confirm`。 |
| **Antigravity Runner** | [`#27106`](https://github.com/paperclipai/paperclip/pull/27106) | PR | **OPEN** | 未合入 | Antigravity 为 MCP 工具加 14 字符前缀 `mcp_paperclip_`，超过 50 字符的连接应用工具名会导致校验失败。**缓解**：精简 Antigravity 绑定的外部应用工具集。 |
| **Discord 健康检查** | [`#22162`](https://github.com/paperclipai/paperclip/issues/22162) | Issue | **OPEN** | 未修复 | 手动调用 `POST /api/tool-connections/:id/health-check` 会将 `chat_sdk` 端点永久标记 `healthStatus: "error"`。**缓解**：禁止在运维中触发该手动检查。 |
| **Execution Policy 调度** | [`#18315`](https://github.com/paperclipai/paperclip/issues/18315)、[`#21470`](https://github.com/paperclipai/paperclip/issues/21470)、[`#17503`](https://github.com/paperclipai/paperclip/pull/17503) | Issues + PR | `#18315`/`#21470` **OPEN**；`#17503` **MERGED** | `#17503` 已在 `1221` | `#17503` 已锁死非 Board 剥离审查阶段；运维需留意 `#18315`（环境租约未释时跳过审查唤醒）及 `#21470`（等人工输入误入审查）。 |
| **Meta Muse（A08）** | [`#21115`](https://github.com/paperclipai/paperclip/issues/21115)、[`#23504`](https://github.com/paperclipai/paperclip/issues/23504)、[`#23712`](https://github.com/paperclipai/paperclip/issues/23712)、[`#23713`](https://github.com/paperclipai/paperclip/issues/23713) | Issues | **OPEN** | 未修复 | 隔离后的挂起操作会卡死 Muse 准入（`external_agent_overlap`）；失联超 2 分钟的接收器仍显示 `ready` 并消耗 10 分钟超时。进一步证明默认禁用 Muse 的必要性。 |
| **其他 Discord 已知限制** | `#24428`、`#23717`、`#22284`、`#13590`、`#19999`、`#22531` | Issues | **OPEN** | 未修复 | 分别涉及：Discord 缺线程历史读取工具、纯 Embed 问答卡兼容、Gateway 初始化超租约 TTL、原始提及 token 漏入标题、失败发布误标成功、不支持 Forum 频道（本方案坚持使用普通文字频道 + Thread）。 |

---

## 5. 社区生态方案评估矩阵（P1 / P2 复用审查）

经检索 GitHub、npm、ClipHub 及 `awesome-paperclip`，`@paperclipai/*` 官方无独立 Discord npm 插件包（原生连接器内置于 `server`）；全生态**不存在**可满足「四真实 Bot 同串 + Paperclip 控制面 + 零冒名 + 完整可靠性」的现成社区扩展：

| 候选项目 | 仓库 / 锁定版本 / SHA | 许可证 | 活跃度与依赖 | 安全、权限与数据流核查 | 评估结论 |
| --- | --- | --- | --- | --- | --- |
| **`michaltakac/paperclip-discord-connector`** | [GitHub](https://github.com/michaltakac/paperclip-discord-connector) · `v0.1.0` · `f0e5b8a5df00`（未发布 npm） | **MIT**（已核验 `LICENSE`） | 0★，4 commits，停更于 `2026-09-04`；零依赖 Node ESM | 通过 `/api/cli-auth/challenges` 将每个用户的**全公司级 Board Token** 以 AES-256-GCM + `discordUserId` AAD 加密落盘（`0600`）。缺少文件锁；无线程、无 outbox、无多 Bot 路由。 | **仅作参考，不直接安装**。宽泛 Board Token 落盘风险高于本方案「默认 UI/CLI 降级」原则；仅保留其加密与临时链接设计思路。 |
| **`capt-marbles/paperclip-discord-bot`** | [GitHub](https://github.com/capt-marbles/paperclip-discord-bot) · `v1.0.0` · `1fc0166911c1`（未发布 npm） | **许可证冲突**（无 `LICENSE` 文件；`package.json` 写 `ISC`；`README` 写 `MIT`） | 0★，1 commit（`2026-03-29`），停更 9 个月；`discord.js` + `got` | 单 Bot 共享一个 `PAPERCLIP_API_KEY` 冒签所有审批与评论；**`isApprover`/`isAdmin` 在未配角色 ID 时默认返回 `true`（全员放行！）**（`src/utils/auth.ts:5,10`）；仅内存 `Set` 轮询，重启失忆。 | **明确拒绝（严禁复制代码）**。许可证冲突 + 默认开放权限漏洞 + 单 Bot 共享密钥，全面违背 `DESIGN.md`。 |
| **`mvanhorn/paperclip-plugin-discord`** | [GitHub](https://github.com/mvanhorn/paperclip-plugin-discord) · npm `0.11.0` · `c2daa49383f8` | **MIT** | 50★，30 forks，主线发布停留在 `2026-08-24`；Plugin SDK | 仅单 `discordBotTokenRef` + 单共享 `paperclipBoardApiKeyRef`（用文本记录用户身份，违背禁冒充）；其“多 Agent 群串”通过单 Bot 加 `**[AgentName]**` 前缀伪装（`src/session-registry.ts:106`）；且在 Paperclip `2026.1023.0+` 上因 SDK 漂移失效（PR `#83` / Issue `#92`）。 | **明确拒绝**。单 Bot 文本伪装身份直接违反四真实 Bot 要求与 A10，且与当前上游不兼容。 |
| **`JuiceDaNinja/PaperClip-Discord-Plugin`** | [GitHub](https://github.com/JuiceDaNinja/PaperClip-Discord-Plugin) · `c7972b6cf915` | **MIT** | 0★，更新于 `2026-10-30` | 直接篡改 `node_modules/.../dist/*` 编译产物的脆弱补丁脚本；作者本人亦明示「上游已有原生 Discord 频道，应优先用原生」。 | **明确拒绝**。升级即破坏，仅作 `mvanhorn@0.11.0` 失效佐证。 |
| **`jmengit/paperclip-notifier`** | [GitHub](https://github.com/jmengit/paperclip-notifier) · `1271c5ed7948` | **MIT** | 0★，更新于 `2026-09-22`；Python + SQLite | 单向只读告警器，使用 Discord Webhook 推送（`DESIGN.md` 禁止 Webhook 代发）；无入站命令、线程和多 Bot。 | **明确拒绝**。 |
| **`devli13/mcp-discord`** | [GitHub](https://github.com/devli13/mcp-discord) · npm `@devli13/mcp-discord` | **MIT** | 0★，更新于 `2026-04-23` | 纯 REST MCP 工具集（26 个 Discord 写/管理接口），直接把 Bot 写权限交给 Agent，破坏 Paperclip 单一事实源与最小权限边界。 | **明确拒绝**。 |
| **`slashbin-io/slashbin-ai-team`** | [GitHub](https://github.com/slashbin-io/slashbin-ai-team) | **MIT** | 13★，更新于 `2026-12-22` | 面向 Claude Code 的独立多 Bot 协调脚手架，非 Paperclip 控制面。 | **仅作架构参考（不复用代码）**。其多 Bot 防循环熔断与单次投递不变式与本方案一致，但零 Paperclip 集成。 |

---

## 6. 上游与社区组件复用复审及自研最小 P4 适配层 7 项强制记录

### 6.1 上游与社区组件复用复审及 Round 4 代码收敛总结（响应 Codex Round 1–3 反馈）

Codex Round 1 指出：**“检查 7,799 行 `src/` 中自建 Gateway、REST、重连及队列与上游能力重叠部分，按模块提供复现证据、可复用库对照与移除条件。零运行时依赖不代表最小维护成本。”** Codex Round 2 与 Round 3 进一步要求：**“优先复用上游正式决策、分页和条件写入接口，禁止新增第二套 Gateway、任务库或审批系统。”** 因此 Round 4 严格保持 3 个锁定官方模块化 Discord SDK（`@discordjs/rest@2.6.3`、`@discordjs/ws@2.0.4`、`discord-api-types@0.38.55`）、**0 新增运行时依赖、0 新增 `src/` 文件（严格 14 个）、0 新增 SQLite 表（严格 10 张，仅增 2 个幂等列）**，并在修复 R3-01..R3-11 的同时主动收敛重复逻辑与清理死代码：

- **收敛合并的公共逻辑（`src/coordinator-context.ts` 等）**：
  - 将原先分散在 `outbound-sync.ts`、`approval-workflow.ts`、`inbound-router.ts` 与 `coordinator-context.ts` 中的重复实现统一收敛至 `src/coordinator-context.ts`：`listAllCommentsAscending`（替代 2 套重复分页循环与 2 处 50 条截断单页查询）、`isCommentShareable`、`extractFormalDeveloperHandoff`、`isFormalReviewApprovalComment`、`detectPendingHumanApprovalStage` / `Detailed`（消除 2 份 ~45 LOC 重复）、`isTerminalIssueStatus`（合并 4 处实现并统一含 `"canceled"`）、`verifyLiveIssueScope`（统一实时范围守卫，覆盖 live/recovery/backfill 三入口）。
  - 在 `src/discord-client.ts` 抽离 `collectSecretValues` 与 `findDuplicateBotTokenRole` 供 `src/cli.ts` 复用；在 `src/redaction.ts` 集中 `formatSafeInternalError` 与 `formatPublicBackendError`；在 `src/store.ts` 将 `mapInboundEventLeaseRow` 归并至 `mapInboundEventRow` 并统一 `toNullableString`。
- **删除的 5 处无调用死代码（0-caller symbols）**：
  1. `extractHandoffShas`（原 `src/coordinator-context.ts`）
  2. `OutboundSync.recoverOnStartup`（原 `src/outbound-sync.ts`）
  3. `StateStore.enqueueOutboxAndAdvanceCursor`（原 `src/store.ts`）
  4. `StateStore.markInboundEventCompleted`（原 `src/store.ts`）
  5. `BotFaultEvent`（原 `src/types.ts`）
- **局部净减效果**：通过收敛公共辅助与删除死代码，`src/outbound-sync.ts` 在完整闭环 R3-02 与 R3-03 的同时实现净减少 **`-48` LOC**（`1,338 -> 1,290`，`+248/-296`）。

| 能力域 / 原自研模块 | Round 1 (`8d350e5`) | Round 2 (`4f4ab82`) | Round 3 (`ca01248`) | Round 4 候选 (`wc -l`) | 候选库 / 上游模块（版本与许可证） | 复审决策 | 关键技术依据、取舍说明与移除条件 |
| --- | ---: | ---: | ---: | ---: | --- | --- | --- |
| **Discord REST 与限流桶**（`src/discord-client.ts`） | 含于 `discord-client.ts`（944 行） | 1,423 | 1,584 | **1,777** | **`@discordjs/rest@2.6.3`**（Apache-2.0，与 Paperclip `v2026.1221.0` 同版）+ **`discord-api-types@0.38.55`**（MIT，同版） | **REPLACED & KEPT** | 每 Bot 独立 `REST` 实例接管限流桶与标准错误，`retries: 0` 防盲重发；Round 4 增设 `respondToInteraction` `treat401AsBotAuthFailure: false` 防过期交互 `401` 误隔离管理 Bot，抽离 `collectSecretValues`/`findDuplicateBotTokenRole` 供 `cli.ts` 复用。 |
| **Discord Gateway v10 与重连**（`src/discord-client.ts`） | 含于 `discord-client.ts`（自写约 185 行） | 1,423 | 1,584 | **1,777** | **`@discordjs/ws@2.0.4`**（Apache-2.0，每 Bot 独立 `Map<number, SessionInfo>` 会话存储） | **REPLACED & KEPT** | 生产 Gateway 全量由 `WebSocketManager` 承接；Round 4 新增每代就绪状态机 `waitForReady(timeoutMs)`，严格仅由当前会话 `WebSocketShardEvents.Ready`/`Resumed` 完成就绪，超时/致命关断立即失败清理且 `verifyBotIdentity` 不提前置 `online`。 |
| **Discord 适配方案对照** | — | — | — | — | `@chat-adapter/discord@4.39.0`；完整 `discord.js@14.27.0` | **REJECTED** | `@chat-adapter/discord` 单 Bot、漏 `allowed_mentions: { parse: [] }`、超 2000 字转附件、漏 `ignoreRepliedUser`/`ignoreRoles`；完整 `discord.js` 在 4-Bot 进程造成 4 倍实体缓存膨胀。 |
| **Paperclip REST 客户端**（`src/paperclip-client.ts`） | 575 | 919 | 919 | **953** | `@paperclipai/shared@2026.1221.0`（MIT，9.36 MB 含 `three@0.185.1`） | **KEPT（薄客户端）** | `@paperclipai/shared` 含 3D 依赖且缺 Board 侧 `wakeup`/`tree-holds`/`executionPolicy`/Muse 端点；Round 4 新增 `PaperclipApiError.detail`（对外仅留安全通用 `message`）及 Muse `204 No Content`/`{ binding: null }` 空体防崩溃护栏。**移除条件**：上游提供轻量无 `three` Board 客户端后替换。 |
| **本地桥接状态库**（`src/store.ts`） | 1,234 | 2,046 | 2,728 | **2,829** | Node 24 原生 **`node:sqlite`**（`DatabaseSync`） | **KEPT（10 表不变）** | 0 新增表，仅幂等增 2 列：`thread_bindings.last_rest_scanned_discord_message_id`（R3-05 分离 REST 扫描游标）与 `inbound_events.interaction_payload_json`（R3-11 分阶段 `/task` 恢复载荷）；新增 `clearReviewedHandoffState`（R3-02）与 `advanceRestScannedWatermark`（R3-05），删 2 处死方法并归并行映射。**移除条件**：上游原生补齐全局去重、共享串队列、分离入站回补与审批/委派/讨论持久化后整体撤除。 |
| **5 文件编排层**（`coordinator*.ts`、`inbound-router.ts`、`outbound-sync.ts`、`approval-workflow.ts`） | 2,970（单体） | 5,075（5 文件） | 7,046（5 文件） | **8,480**（5 文件：`176` + `1,420` + `1,678` + `1,290` + `3,916`） | 上游原生 `chat-channels`（仍缺 `#25170`/`#13591`/A05/A07/A09/A11） | **CONVERGED & KEPT** | 公共分页/可分享/正式交接/正式批准/阶段检测/范围守卫全部收敛至 `coordinator-context.ts`；`outbound-sync.ts` 净减 `-48` LOC；闭环 R3-01..R3-08 与 R3-10..R3-11。 |

#### 诚实 LOC 变化账本（`ca01248` `15,738` 行 → Round 4 候选 `17,872` 行，全部 14/14 `src/*.ts` 精确 `wc -l`）

| 源文件 | Round 1 (`8d350e5`) | Round 2 (`4f4ab82`) | Round 3 (`ca01248`) | Round 4 候选 (`wc -l`) | 相对 `ca01248` 净变化（增/删） | Round 4 收敛与修复摘要 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `src/approval-workflow.ts` | —（原合于 `coordinator.ts`） | 2,224 | 3,240 | **3,916** | `+676`（`+970/-294`） | R3-01/02 点击实时复验根评论、撤回清理（含无前置同步的审查批准撤回与 `completedStageIds` 对称性）与 `handoffCommentId === null` 兼容、R3-04 `/note` 实时范围守卫、R3-07/08 全分页+可分享核对与不确定保待办、R3-10 固定公开错文+`err-<8hex>`、R3-11 `/task` 租约分段恢复 `recoverPendingTaskCreations`；删重复 `isTerminalIssueStatus`/`detectPendingHumanApprovalStage` |
| `src/cli.ts` | 230 | 831 | 1,357 | **1,681** | `+324`（`+459/-135`） | R3-09 `waitForReady(gatewayReadyTimeoutMs)` 门禁（仅 `READY`/`RESUMED` 完成一次恢复，超时与致命关断不报成功）、复用 `discord-client` 秘密/防重辅助、`runPollTick()` 自动触发建单与入站恢复 |
| `src/config.ts` | 599 | 607 | 607 | **607** | `0` | 保持不变 |
| `src/coordinator-context.ts` | — | 636 | 792 | **1,420** | `+628`（`+713/-85`） | 集中全部跨模块公共辅助（`listAllCommentsAscending`、`isCommentShareable`、`extractFormalDeveloperHandoff`、`isFormalReviewApprovalComment`、`detectPendingHumanApprovalStage*`、`isTerminalIssueStatus`、`verifyLiveIssueScope`）、R3-06 四态 `resolveVerifiedDelegatedChildTask` + `DelegatedChildLookupUnavailableError`；删死代码 `extractHandoffShas` |
| `src/coordinator.ts` | 2,970 | 151 | 159 | **176** | `+17`（`+18/-1`） | 暴露 `recoverPendingTaskCreations()` / `recoverIncompleteInboundEvents()` 并接入 `recoverOnStartup()` 首位 |
| `src/discord-client.ts` | 944 | 1,423 | 1,584 | **1,777** | `+193`（`+273/-80`） | R3-09 `DiscordGatewaySession.waitForReady(timeoutMs)` 每代就绪状态机、`verifyBotIdentity` 不对已降级 Bot 提前置 `online`、`respondToInteraction` 设 `treat401AsBotAuthFailure: false`、抽离共享令牌脱敏/防重辅助 |
| `src/inbound-router.ts` | — | 1,188 | 1,517 | **1,678** | `+161`（`+211/-50`） | R3-04 三入口统一 `verifyLiveIssueScope`（瞬时失败闭合重试）、R3-05 `backfillInboundThreads` 严格基于分离游标 `lastRestScannedDiscordMessageId`、R3-06 遇 `lookup_unavailable` 抛错保映射防重复子任务 |
| `src/index.ts` | 16 | 12 | 12 | **12** | `0` | 保持不变 |
| `src/muse-gate.ts` | 313 | 313 | 313 | **313** | `0` | 保持不变 |
| `src/outbound-sync.ts` | — | 876 | 1,338 | **1,290** | **`-48`**（`+248/-296`） | **净减 `-48` LOC**：收敛至 `coordinator-context.ts` 公共辅助、删死代码 `OutboundSync.recoverOnStartup`；闭环 R3-02 早退前检测交接/审查撤回与 R3-03 正式批准证据 + `completedStageIds`/`lastDecisionOutcome` 门禁 |
| `src/paperclip-client.ts` | 575 | 919 | 919 | **953** | `+34`（`+49/-15`） | R3-10 `PaperclipApiError.detail` 隔离后端诊断体，Muse `getMuseBinding` `{ binding: null }` 与 `204 No Content` 空体护栏 |
| `src/redaction.ts` | 250 | 250 | 250 | **282** | `+32`（`+32/-0`） | R3-10 集中 `formatSafeInternalError`（脱敏限长 500 字符供 `audit_log`）与 `formatPublicBackendError(correlationId)`（固定安全公开模板） |
| `src/store.ts` | 1,234 | 2,046 | 2,728 | **2,829** | `+101`（`+226/-125`） | 0 新表、2 幂等新列（`last_rest_scanned_discord_message_id`、`interaction_payload_json`）、R3-02 `clearReviewedHandoffState`、R3-05 `advanceRestScannedWatermark`、R3-11 `recordInboundInteractionPayload`/`listIncompleteInboundEvents` 含 `slash_task`；删 2 死方法并归并行映射 |
| `src/types.ts` | 668 | 859 | 922 | **938** | `+16`（`+27/-11`） | 新增 `GatewayReadyResult`、`SlashTaskRecoveryPayload`、`ThreadBindingStatus: "pending_verification"`、`ExecutionState.{completedStageIds,lastDecisionId,lastDecisionOutcome}`、`lastRestScannedDiscordMessageId`、`interactionPayloadJson`；删死类型 `BotFaultEvent` |
| **合计（14 文件）** | **7,799**（10 文件） | **12,335**（14 文件） | **15,738**（14 文件） | **17,872**（14 文件） | **`+2,134`**（`+3,226/-1,092`） | **0 新表、0 新运行时依赖、0 新 `src/` 文件；删 5 处死代码，`outbound-sync.ts` 净减 `-48` LOC** |

---

### 6.2 最小单写 P4 适配层 7 项强制记录台账（全覆盖当前 14 个 `src/*.ts` 文件）

在未打补丁的 Paperclip `v2026.1221.0` 上，共享协作频道必须**停用 Paperclip 原生 Discord 端点**以维持严格单写入者边界，同时保留 Paperclip `v2026.1221.0` 作为唯一任务/评论/执行策略/返工计数/`tree-holds`/Muse 事实源。以下 13 个模块条目覆盖当前 `src/` 下的**全部 14 个源文件**（`src/config.ts`、`src/redaction.ts`、`src/store.ts`、`src/paperclip-client.ts`、`src/discord-client.ts`、`src/muse-gate.ts`、`src/coordinator-context.ts`、`src/inbound-router.ts`、`src/outbound-sync.ts`、`src/approval-workflow.ts`、`src/coordinator.ts`、`src/cli.ts`、`src/types.ts`、`src/index.ts`），每项逐一履行 7 项强制记录：

#### 模块 1：`src/config.ts`（607 LOC — 配置加载、启动绑定校验与安全自检）
1. **对应需求**：`DESIGN.md` §0、§1、§4 及 `A04`、`A08`、`A10`、`A11`（白名单、回环限制、4 Bot 唯一绑定、项目别名隔离、零密钥泄露自检）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）及 `master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`），核验日 `2026-12-25`。
3. **上游已有功能**：原生 Discord 端点校验 `(provider, botExternalId)` 唯一性及基础凭证有效性（`chat-discord.ts:207-246`、`chat_channels.ts:166-173`）。
4. **可复现的真实缺口**：原生 `chat_endpoints_agent_idx` 非唯一（允许多 Bot 绑同一 Agent）；Discord 默认 `allowUnlinkedPeople: true`；缺少单配置文件内的 4-App 全局防重、项目别名与合法 Agent 白名单校验、以及 Muse 启动前裸 HTTPS 强校验。
5. **已评估的社区方案**：`capt-marbles` 存在未配角色默认 `true` 漏洞；`mvanhorn` 仅单 Bot 配置；均被拒绝。
6. **最小实现方式**：仅使用 Node 24 内置 `node:fs`、`node:path`、`URL`，实现 `loadConfig`、`validateConfig`、`selfCheckConfig`。强制拒绝非回环 `baseUrl`（测试开关除外）、重复 Token/`botUserId`/`applicationId`/`paperclipAgentId`、空白名单、及未配裸 HTTPS `publicBaseUrl` 却开启 Muse；自检仅报告缺失环境变量名与结构错误，绝不回显凭据值。
7. **上游未来支持后如何移除**：当上游支持多 Bot 共享频道组配置、唯一 `assignedAgentId` 约束及默认拒绝未配对用户时，停用本适配层并在上游配置中重跑 A04/A08/A10/A11 通过后直接删除。

#### 模块 2：`src/redaction.ts`（282 LOC — 脱敏、零自动提及、保序纯文本分片与 R3-10 公开/内部错误边界）
1. **对应需求**：`DESIGN.md` §2、§3 及 `A04`、`A05`、`R3-10`（密钥遮盖与 `[脱敏]`/`[原文]`/`[系统摘要]` 标注、禁用群体/角色/自动提及、无附件 2000 字保序分片、稳定来源指纹 `[pdt:<12-hex>]`，以及对外固定安全错误模板 + 关联 ID、对内限长脱敏审计）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）及 `master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`），核验日 `2026-12-25`。
3. **上游已有功能**：`chat-publication-projection.ts:24-66, 261-285` 已内置密钥/推理/私钥脱敏与 `@everyone`/`@here` 中和。
4. **可复现的真实缺口**：`@chat-adapter/discord` 补丁在 `postMessage`/`editMessage` 遗漏 `allowed_mentions: { parse: [] }`；超过 2000 字符会上传 `paperclip-response.md` 附件而非保序文本拆分；缺少面向模糊投递自查的紧凑来源指纹与统一的公开错误关联 ID 隔离层。
5. **已评估的社区方案**：`mvanhorn` 仅在语音 Webhook 路径设置 `allowed_mentions: { parse: [] }`，其余路径缺失；无合适轻量脱敏分片库可替代。
6. **最小实现方式**：仅使用 Node 24 内置 `node:crypto` + 正则，遮盖 Discord Token、Bearer、`pcp_board_*`、API Key（`sk-`/`AIza` 等）、PEM 私钥及 URL 查询密钥并置 `redacted` 标志；中和 `@everyone`/`@here`/`<@&roleId>` 并恒输出 `allowed_mentions: { parse: [] }`；按 ≤2000 字符保序拆分并附加确定性来源标签 `[pdt:<12-hex>]`；Round 4 新增 `formatSafeInternalError(err, extraSecrets?)`（脱敏且截断至 500 字符，仅供 `audit_log`）与 `formatPublicBackendError(correlationId)`（固定安全中文模板，绝不插值 `err.message` 或 `PaperclipApiError.detail`）。
7. **上游未来支持后如何移除**：待上游在 `@chat-adapter/discord` 所有 POST/PATCH 补齐 `allowed_mentions: { parse: [] }`、提供无附件纯文本拆分模式、来源指纹核对与对外错误隔离后，停用适配层并重跑 A04/A05 验证通过即可移除。

#### 模块 3：`src/store.ts`（2,829 LOC — 最小本地桥接状态库，10 表不变，非第二套任务系统）
1. **对应需求**：`DESIGN.md` §0、§2、§3 及 `A01`、`A02`、`A05`、`A07`、`A09`、`R2-01`–`R2-03`、`R2-05`、`R3-02`、`R3-05`、`R3-11`（P1-01 并发入站租约与崩溃工件持久化、P1-02 连续正序游标 vs 非推进尾扫、R3-05 分离 REST 扫描游标与 Gateway 实时进度、R2-01/R3-02 正式交接/已审 SHA 原子清空与审批挑战作废、R2-03 持久化委派子任务映射、R2-05 原子讨论轮次推进与逐人待办、R3-11 `/task` 分段恢复载荷、outbox/回执/模糊发送追踪、脱敏审计日志）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）及 `master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`），核验日 `2026-12-25`。
3. **上游已有功能**：原生在 Postgres 维护单端点 `chat_deliveries`、`chat_conversations`、`chat_publications` 与 `chat_endpoint_leases`。
4. **可复现的真实缺口**：原生去重键包含 `endpointId` 导致四 Bot 并发建重单（A09）；缺少按 `issue_id` 驱动公开 Comments API 连续分页的外部游标、跨 Bot 共享串映射、分离 REST 扫描游标与连续完成区间入站水位、正式交接与已审 SHA 原子清理、真实委派子任务注册表、原子讨论分派待办表，以及 `/task` 分段恢复与绑定候选 SHA + TTL + 一次性 nonce 的审批挑战表。
5. **已评估的社区方案**：`capt-marbles` 仅用易失内存 `Set`；`michaltakac` 仅用无锁 JSON 文件存 Token；`jmengit` 仅为单向 Webhook 通知库；`better-sqlite3` 需 C++ 原生编译且易遇 Node 24 ABI 漂移；均不如直接复用 Node 24 原生 `node:sqlite`。
6. **最小实现方式**：直接使用 Node 24 内置 `node:sqlite`（`DatabaseSync`）+ `BEGIN IMMEDIATE` 原子事务与幂等原地 Schema 迁移（`PRAGMA table_info` + `ALTER TABLE` / `CREATE TABLE IF NOT EXISTS`），维持 **10 张**桥接可靠性小表（Round 4 **0 新增表**，仅增 2 列，并删除死方法 `enqueueOutboxAndAdvanceCursor`/`markInboundEventCompleted` 且归并行映射）：
   - `thread_bindings`（含 `handoff_comment_id`、`reviewed_head_sha`、`reviewed_stage_attempt_id` 及 Round 4 新增列 `last_rest_scanned_discord_message_id`；`clearReviewedHandoffState` 单事务清空全部交接/审查字段并作废开放审批挑战；`advanceRestScannedWatermark` 仅由 REST 分页严格按 `< getOldestIncompleteThreadMessageId` 单调推进，绝不与 Gateway 实时进度 `last_inbound_discord_message_id` 混用）
   - `inbound_events`（全局 `UNIQUE(guild_id, channel_id, message_id)` + `lease_owner`/`lease_expires_at`/`created_issue_id`/`created_thread_id`/`raw_mentions_json`/`reply_author_id` + Round 4 新增列 `interaction_payload_json`；`recordInboundInteractionPayload` 与 `listIncompleteInboundEvents` 统一覆盖未完成 `slash_task`/`root_mention`/`thread_reply`/`thread_message`）
   - `inbound_deliveries`、`issue_cursors`、`outbox_deliveries`、`delivery_receipts`、`approval_challenges`、`audit_log`、`delegated_child_tasks`、`discuss_round_dispatches`
   所有 ID 以字符串存储，**绝不复制 Paperclip 任务主体、返工计数或执行策略**。
7. **上游未来支持后如何移除**：当上游原生具备全局 `(guildId, channelId, messageId)` 去重、多 Bot 共享串发布队列、分离 REST 游标入站回补、正式交接/已审 SHA 审批确认、委派映射、`/task` 分段恢复及原子讨论分派后，停止适配层、归档或删除本地 SQLite 状态文件，直接切回 Paperclip Postgres 状态并重跑 A01–A11 验证。

#### 模块 4：`src/paperclip-client.ts`（953 LOC — Paperclip `v2026.1221.0` 公开 REST 契约客户端）
1. **对应需求**：`DESIGN.md` §1、§2、§3、§4 及 `A01`–`A08`、`R3-10`（未启动建单与读回推广、分页评论与重扫、headless 幂等评论与 `stale_reply_cursor`、P1-04 `payload.issueId` 唤醒/5 态回执/`createChildIssue`/`getHeartbeatRun`、P1-05 `activePauseHold` 根与祖先暂停/`wakeFailures` 释放解析、人类独立 Token 审批、R3-10 `PaperclipApiError.detail` 内部诊断隔离与 Muse `204`/`null` 防崩溃护栏）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）及 `master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`），核验日 `2026-12-25`。
3. **上游已有功能**：上述全部控制面端点均由 Paperclip `v2026.1221.0` 公开 REST API 原生实现并已逐项源码核验（见第 3 节；真实线协议差异清单见 §3.2）。
4. **可复现的真实缺口**：`@paperclipai/plugin-sdk` 未暴露 `executionPolicy` 创建/回读/审批、`listComments` 分页、`createComment` 游标幂等与 `tree-holds`；`@paperclipai/shared@2026.1221.0` 达 `9.36 MB`（依赖 `three@0.185.1`）且其 SDK 不含 Board `wakeup`/`tree-holds`/`executionPolicy`/Muse 端点。
5. **已评估的社区方案**：无现成支持 `v2026.1221.0` 全套 `executionPolicy`、`tree-holds`、`stale_reply_cursor`、5 态 `wakeup` 与 Muse 端点的轻量社区 SDK。
6. **最小实现方式**：仅使用 Node 24 原生 `fetch`（支持离线测试注入 `fetchImpl`），薄封装严格对齐第 3 节公开 REST 契约；Round 4 为 `PaperclipApiError` 拆分安全通用 `message`（`HTTP <status> (<code?>)`）与仅供内部脱敏审计的 `detail` 字段，避免后端原始诊断文本经异常消息外泄；加固 `getMuseBinding`（`data.binding == null -> null`）及 `revokeMuseBinding`/`attestMuseStop`/`attestMuseDetectorCleanup` 遇到 `204 No Content` 空体不抛 `TypeError`（Muse 真实写载荷 `.strict()` 对齐提示见 §3.2）。
7. **上游未来支持后如何移除**：当上游将多 Bot 共享串逻辑并入核心服务，或发布不含 `three` 的轻量 `@paperclipai/board-client` / 补齐 Plugin SDK 全部缺口时，直接替换或删除本客户端。

#### 模块 5：`src/discord-client.ts`（1,777 LOC — 基于 `@discordjs/rest` + `@discordjs/ws` + `discord-api-types` 的四 Bot 管理器与 R3-09 Gateway 就绪门禁）
1. **对应需求**：`DESIGN.md` §0、§3 及 `A01`、`A04`、`A05`、`A09`、`A10`、`A11`、`R2-04`、`R2-06`、`R3-09`（4 独立 App 弹性验身、仅管理 Bot 注册命令与建串发卡、Discord 原生 Deferred ACK `type: 5` 与 `PATCH @original` 3 秒时限合规、webhook/interaction 令牌脱敏与 `treat401AsBotAuthFailure: false` 防过期交互 401 误隔离管理 Bot、各 Agent Bot 用自有 Token 发本人评论、R3-09 每代 Gateway `READY`/`RESUMED` 就绪等待与超时/致命关断即时失败清理、回调异常零未捕获拒绝、429 限流、模糊发送识别及 REST 历史回补）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）及 `master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`），核验日 `2026-12-25`。
3. **上游已有功能**：原生支持 4 独立 App 凭据核验（`/users/@me`、`/oauth2/applications/@me`）、单端点独立 Gateway 租约与 `429 Retry-After`。
4. **可复现的真实缺口**：原生每端点都会注册重复 `/paperclip`；无法让非开串 Bot 在共享串以自身 Token 发帖；`@chat-adapter/discord` 漏设 `allowed_mentions: { parse: [] }` 且超 2000 字上传附件；缺少 `GET /channels/{id}/messages?after=...` 入站历史回补、3 秒内原生 Deferred ACK + Webhook 原回复编辑，以及管理 Bot 严格等待 Gateway `READY`/`RESUMED` 后的受控恢复。
5. **已评估的社区与生态方案**：保持官方模块化 SDK——`@discordjs/rest@2.6.3`（Apache-2.0）、`@discordjs/ws@2.0.4`（Apache-2.0）、`discord-api-types@0.38.55`（MIT）；拒绝 `@chat-adapter/discord@4.39.0`、完整 `discord.js@14.27.0` 及不安全社区插件。
6. **最小实现方式**：每个启用 Bot 持有独立 `@discordjs/rest`（`retries: 0`, `rejectOnRateLimit: () => true`）与独立 `@discordjs/ws` `WebSocketManager`（隔离每 Bot `Map<number, SessionInfo>`）；Round 4 在 `DiscordGatewaySession` 新增每代就绪状态机与 `waitForReady(timeoutMs = 15_000)`，严格在当前会话 `WebSocketShardEvents.Ready`/`Resumed`（含垫片 `GatewayDispatchEvents.Ready`/`Resumed`）才返回 `{ ok: true }`，在 `Closed`/`Error`/`SocketError`/`connect()` 拒绝/`stop()` 或 `.unref()` 超时时先落盘失败状态（携带精确 `fatal` 与 `closeCode`）再触发 `onBotError`；`verifyBotIdentity` 对已降级 Bot 绝不提前置为 `"online"`；`respondToInteraction` 传 `treat401AsBotAuthFailure: false` 与 `editOriginalInteractionResponse` 的 `auth: false` 共同杜绝过期交互 `401` 误隔离管理 Bot；抽离共享 `collectSecretValues` 与 `findDuplicateBotTokenRole` 供 `src/cli.ts` 复用。
7. **上游未来支持后如何移除**：当上游支持管理 Bot 独占命令注册、原生 Deferred ACK、共享串按 `authorAgentId -> endpointId` 选 Bot 发帖、全路径 `allowed_mentions: { parse: [] }` 及 REST 入站回补后，禁用 P4 适配层、重新启用原生 Discord 端点并重跑 A01–A11 验证通过后移除。

#### 模块 6：`src/muse-gate.ts`（313 LOC — A08 Meta Muse 准入、脱敏研究简报与撤权/停机分账）
1. **对应需求**：`DESIGN.md` §0、§4 及 `A08`（默认禁用、严格就绪门禁、研究简报禁源码与密钥、撤权与远端停止/检测器清理分账、缺席透明跳过不伪造）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）及 `master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`），核验日 `2026-12-25`。
3. **上游已有功能**：原生实现完整的 Muse OAuth2 PKCE、signal 检测、readiness challenge、`revoke`（`externalStopConfirmed: false`）、`attest-stop` 与 `attest-detector-cleanup` 协议。
4. **可复现的真实缺口**：原生 Muse 处于实验未联调状态（且存在 `#21115` 挂起操作卡死与 `#23504` 静默失联仍标 `ready`）；Discord 侧缺乏对研究简报剥离源码/凭据的前置审查及“Muse 未启用/未就绪时在讨论串明确跳过而不替补”的编排门禁。
5. **已评估的社区方案**：社区无任何 Meta Muse Personal Agent 适配插件。
6. **最小实现方式**：无额外外部依赖，默认关闭；派发前联合校验 `authenticated`、裸 HTTPS `publicBaseUrl`、`enableMuse`、`enableNativeRunner` 及 `status === "ready" && receiverContactAt && verifiedReplyAt && credentialState === "active"`；拦截含源码块/密钥/文件路径的研究简报；调用撤权后显式保留 `externalStopConfirmed: false` 并引导分别记录 `attest-stop` 与 `attest-detector-cleanup`（真实启用前须先按 §3.2 第 3 项对齐 `.strict()` 写载荷）。
7. **上游未来支持后如何移除**：当上游 Muse 退出实验并内置与 Discord 协作串的数据边界策略及活跃心跳检测（修复 `#21115`/`#23504`）后，停用本门禁模块并重跑 A08 验收通过后移除。

#### 模块 7：`src/coordinator-context.ts`（1,420 LOC — 共享编排上下文、收敛公共辅助、P1-04 无覆写唤醒与 R3-04/R3-06 实时核验）
1. **对应需求**：`DESIGN.md` §0–§3 及 `A01`、`A03`、`A06`、`A09`、`P1-04`、`R2-03`、`R3-01`–`R3-08`（集中跨模块公共算法以消除分叉与重复、无覆写唤醒、统一实时项目范围守卫、以及区分「瞬时查询失败」与「确认失效」的四态委派子任务核验）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`），核验日 `2026-12-25`。
3. **上游已有功能**：原生提供 `POST /api/agents/:id/wakeup`、`GET /api/heartbeat-runs/:runId`、`POST /api/issues/:id/children` 及 `GET /api/issues/:id/comments` 正序分页。
4. **可复现的真实缺口**：原生不支持共享 Discord 串多参与者无覆写并发分派、未提供跨模块统一的可分享/正式交接/正式批准/实时范围核验原语，且缺少委派子任务瞬时查询故障的防重派护栏。
5. **已评估的社区方案**：无社区组件支持 Paperclip `v2026.1221.0` 的 `wakeup` 五态核对、正式交接/批准解析与实时核验的委派子任务注册表。
6. **最小实现方式**：Round 4 将全仓库重复辅助收敛于此并删除死代码 `extractHandoffShas`：统一导出并挂载 `isTerminalIssueStatus`（含 `"canceled"`）、`listAllCommentsAscending`（支持 `afterCommentId`/`maxPages`/`pageSize`/`truncated`/`onPage` 与重复尾 ID 保护）、`isCommentShareable`、`extractFormalDeveloperHandoff`、`isFormalReviewApprovalComment`（中英否定/推迟/未审拒批 + 排他错 SHA 拒批 + 正式批准词核验）、`detectPendingHumanApprovalStage`/`Detailed`（拒绝 `lastDecisionOutcome === "changes_requested"`）、三态 `verifyLiveIssueScope`（`authorized | out_of_scope | unavailable`）；并将 `resolveVerifiedDelegatedChildTask` 升级为四态 `{ verified | none | confirmed_invalid | lookup_unavailable }` + `DelegatedChildLookupUnavailableError`，瞬时 `getIssue` 故障保留原映射且闭合拒绝创建重复子任务，仅确认 `404` 或 6 项不变式失配时停用映射。
7. **上游未来支持后如何移除**：当上游原生支持共享串多参与者精确委派关联、统一唤醒回执与跨入口项目范围守卫后，随 P4 编排层一并移除。

#### 模块 8：`src/inbound-router.ts`（1,678 LOC — P1-01 并发入站租约、R3-04 全入口实时范围守卫、R3-05 分离 REST 扫描游标与 R3-06 防重复委派）
1. **对应需求**：`DESIGN.md` §0、§2、§3 及 `A03`、`A04`、`A05`、`A09`、`P1-01`、`P1-02`、`R2-02`、`R2-03`、`R3-04`、`R3-05`、`R3-06`（四 Bot 并发单次建单建串、空正文防抢占、串内/恢复/回补三入口统一实时项目范围检查、分离 REST 扫描游标与 Gateway 实时进度防漏断线消息、以及委派子任务查询瞬时失败保留映射等待重试）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）及 `master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`），核验日 `2026-12-25`。
3. **上游已有功能**：原生在单端点层面丢弃 `author.bot` 与系统消息并校验频道配置。
4. **可复现的真实缺口**：原生按 `(endpointId, providerEventId)` 去重（多 Bot 建重单）、空正文写占位词、串内 `@Codex` 唤醒全员、漏过引用回复与角色提及，且完全缺失分离 REST 游标的入站历史回补与全入口实时跨项目迁移防护。
5. **已评估的社区方案**：`slashbin-ai-team` 仅面向 Claude Code 且零 Paperclip 集成；其余社区插件均为单 Bot，均不可复用。
6. **最小实现方式**：三入口（`handleThreadMessage`、`recoverIncompleteInboundEvents`、`backfillInboundThreads`）在任何写评论或唤醒前统一调用 `this.ctx.verifyLiveIssueScope(binding)`——`out_of_scope` 标记 `"ignored"` 并审计 `inbound_scope_violation`（零写零唤），`unavailable` 闭合保持 `"failed"` 并阻断 REST 游标前移等待重试（绝不旁路写入）；`backfillInboundThreads` 严格从 `binding.lastRestScannedDiscordMessageId ?? "0"` 正序分页并通过 `advanceRestScannedWatermark` 按连续核对推进，实时 Gateway 仅更新 `recomputeContiguousInboundWatermark`（互不遮蔽）；串内 `@Agent` 遇 `lookup_unavailable` 抛出 `DelegatedChildLookupUnavailableError` 保留 `wake:<agentId>` 为 `"failed"` 待重试而不建重复子任务。
7. **上游未来支持后如何移除**：当上游原生实现全局 `(guildId, channelId, messageId)` 并发去重、全入口实时项目范围守卫、精准委派 `@Bot` 路由、引用/角色过滤及带分离 REST 游标的入站回补并在 A03/A04/A05/A09 通过后移除。

#### 模块 9：`src/outbound-sync.ts`（1,290 LOC，Round 4 净减 `-48` LOC — R3-02 早退前撤回检测、R3-03 正式审查证据与突发失效、连续正序分页/删锚恢复与 Outbox 排空）
1. **对应需求**：`DESIGN.md` §2、§3 及 `A01`、`A02`、`A05`、`A10`、`A11`、`P1-02`、`P1-03`、`R2-01`、`R2-05`、`R3-02`、`R3-03`（早退前核验交接与审查批准是否被撤回、要求与版本/阶段绑定的正式审查批准证据、零遗漏连续正序分页与删锚恢复、子任务汇总、墓碑撤回告警、按 Bot 分道 FIFO Outbox 排空及同步前排空讨论分派）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）及 `master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`），核验日 `2026-12-25`。
3. **上游已有功能**：原生具备单端点出站发布队列、`429 Retry-After` 及 `delivery_unknown` 隔离。
4. **可复现的真实缺口**：原生受 `#25170`/`#13591` 阻断跨 Agent 与子任务回传、无 `deletedAt` 撤回同步、无 `delivery_unknown` 串历史自动比对告警、无正式交接/撤回失效/正式审查证据校验；且服务端评论 CTE 在锚点缺失时静默返回 `[]`。
5. **已评估的社区方案**：社区无支持 Paperclip 多 Bot 分道 Outbox、正式交接/撤回校验与 CTE 删锚恢复的现成方案。
6. **最小实现方式**：Round 4 删除死方法 `OutboundSync.recoverOnStartup` 及全部本地重复辅助，统一委托 `this.ctx.listAllCommentsAscending(..., { onPage })` 与 `this.ctx.*` 实现净减 **`-48` LOC**；在 `processCommentPage` 与 `reconcileReviewedHeadSha` 的**同 attempt 早退检查之前**强制校验 `handoffCommentId` 与审查批准评论仍存在且未 `deletedAt` 且仍解析为 `candidateHeadSha`，一旦撤回即调用 `clearReviewedHandoffState` 原子清空并作废开放审批挑战；在 `reconcileReviewedHeadSha` 与同批突发失效检查中联合校验 `lastDecisionOutcome !== "changes_requested"`、`completedStageIds`（若上游返回）、未截断全量历史与晚于交接的 `isFormalReviewApprovalComment` 正式批准证据，彻底杜绝闲聊/未审评论误绑 `reviewedHeadSha`。
7. **上游未来支持后如何移除**：当上游修复 `#25170`/`#13591`、支持多 Bot 共享串发帖、正式交接/已审版本契约、评论撤回同步与 `delivery_unknown` 自动对账并重跑 A01/A02/A05/A07/A10/A11 通过后移除。

#### 模块 10：`src/approval-workflow.ts`（3,916 LOC — R3-01/02 点击前实时核验与审批撤回清理、R3-04 `/note` 实时范围守卫、R3-07/08 全分页可分享讨论对账、R3-10 公开错误隔离、R3-11 分段 `/task` 恢复与 Deferred ACK）
1. **对应需求**：`DESIGN.md` §1–§3 及 `A04`、`A06`、`A07`、`A10`、`A11`、`P1-03`、`P1-05`、`R2-01`、`R2-04`、`R2-05`、`R3-01`、`R3-02`、`R3-04`、`R3-07`、`R3-08`、`R3-10`、`R3-11`（Paperclip 管理 Bot 独占命令与 A07 按钮、3 秒内 Deferred ACK、`/note` 写前实时项目范围守卫、按钮点击前实时重拉根评论核对换版/撤回/正式批准与条件提交、全分页且仅认有效共享回复的讨论重发对账、固定公开错误文案 + `err-<8hex>` 内部脱敏审计、以及 `/task` 分步落盘资源 ID 与未核验禁提升恢复）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）及 `master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`），核验日 `2026-12-25`。
3. **上游已有功能**：原生承担 `executionPolicy` 3 轮返工状态机与 `tree-holds` 暂停/释放控制面，并提供单端点 `/paperclip status|new|close`。
4. **可复现的真实缺口**：原生 Discord 缺 `/task`/`/pause`/`/resume`/`/note`、排除了 `request_confirmation` 按钮、无候选 SHA+已审版本+TTL 实时点击复验且受 `#25976` Web UI 审批死锁影响；同时原生不会在共享串提供可靠两轮讨论全分页对账或 `/task` 分阶段零孤儿恢复。
5. **已评估的社区方案**：`capt-marbles` 存在默认全员放行漏洞与共享密钥冒签；`mvanhorn` 为单 Bot 共享密钥；均被拒绝。
6. **最小实现方式**：Round 4 删除本地重复的 `isTerminalIssueStatus` 与 `detectPendingHumanApprovalStage` 改委托 `this.ctx.*`；在 `/note` 写评论前统一接入 `verifyLiveIssueScope(binding, { allowTerminal: true })`（跨项目/跨公司拒绝、查询暂不可用闭合报错零写入）；在 `handleComponentInteraction` 消费挑战或提交带 `expectedExecutionStageId`+`expectedExecutionStageAttemptId` 的 `PATCH` 之前，实时调用 `getIssue` + `listAllCommentsAscending`（失败或截断即闭合拒绝 `live_evidence_unavailable`，已绑定交接被删即 `clearReviewedHandoffState` + 拒批，发现新正式交接即作废旧卡并拒批，点击时 `lastDecisionOutcome === "changes_requested"`、缺前置 `completedStageIds` 或正式审查批准撤回均清空 `reviewedHeadSha`、作废开放挑战并记审计 `review_approval_retracted_invalidated`，同时兼容 `/task head_sha` 未绑定 `handoffCommentId` 的正式已审验收）；在 `reconcilePriorDiscussDispatchAttempt` 改用 `listAllCommentsAscending` + `isCommentShareable`；在 `respondWithDeferredAck` 与讨论失败告警公开输出 `formatPublicBackendError(correlationId)`（`err-<8hex>`）；将 `/task` 迁移至 `acquireInboundEventLease`（`targetKind: "slash_task"` + `interactionPayloadJson` + 确定性 `idempotencyKey`）并由 `recoverPendingTaskCreations()` 复验后无孤儿复用恢复。
7. **上游未来支持后如何移除**：当上游修复 `#25976`、提供管理 Bot 独占命令（含原生 Deferred ACK）与带已审 SHA/TTL 实时复验的原生 Discord 人类确认流、并补齐祖先暂停播报与可靠讨论控流后，重跑 A06/A07/A11 通过即可移除。

#### 模块 11：`src/coordinator.ts`（176 LOC — 编排薄门面与启动崩溃恢复入口）
1. **对应需求**：`DESIGN.md` §0–§3 及 `A01`–`A11`、`R2-02`、`R2-05`、`R3-11`（向 CLI 与测试套件暴露稳定单一的 `TeamCoordinator` 外观接口，并串联启动恢复流水线 `recoverOnStartup` 及稳态轮询自愈入口）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`），核验日 `2026-12-25`。
3. **上游已有功能**：Paperclip 服务端内置单端点生命周期编排，但不包含跨 4 Bot 的单写恢复闭环。
4. **可复现的真实缺口**：拆分原 2,970 行单体后，需要零业务逻辑的薄门面维持 100% 向后兼容 API，并确保启动恢复按严格顺序执行：`recoverPendingTaskCreations` → `recoverStaleInFlightOnStartup` → `reconcileDeliveryUnknown` → `recoverIncompleteInboundEvents` → `backfillInboundThreads` → `drainPendingDiscussDispatches` → `syncAllThreads({ forceRescan: true })` → `drainOutbox`。
5. **已评估的社区方案**：无现成多 Bot Paperclip 编排门面。
6. **最小实现方式**：仅 176 行纯委托门面，装配 `CoordinatorContext`、`ApprovalWorkflow`、`InboundRouter` 与 `OutboundSync`，Round 4 暴露 `recoverPendingTaskCreations()` 与 `recoverIncompleteInboundEvents()` 供 `BotSupervisor.runPollTick()` 调用并在 `recoverOnStartup` 首位执行建单恢复。
7. **上游未来支持后如何移除**：当模块 7–10 全部由上游原生替代后同步删除。

#### 模块 12：`src/cli.ts`（1,681 LOC — 运维 CLI 入口与 P1-06 / R2-06 / R3-09 `BotSupervisor` 故障隔离监管器）
1. **对应需求**：`DESIGN.md` §0、§4、`ANTIGRAVITY.md` 第 6 步及 `A05`、`A10`、`A11`、`P1-06`、`R2-06`、`R3-09`（零密钥泄露 `self-check`、启动前 4-Bot `verify-bindings`、单 Agent Bot 降级隔离、Paperclip 管理 Bot 运行期受控恢复必须经 Gateway `READY`/`RESUMED` 门禁确认、超时与致命关断不误报成功，以及稳态轮询自愈）。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`），核验日 `2026-12-25`。
3. **上游已有功能**：Paperclip 内置 `paperclipai` 服务端进程与单端点网关租约监管。
4. **可复现的真实缺口**：独立 P4 适配层需要独立进程生命周期管理，在多 Bot 场景严格区分启动期硬拒绝、单 Agent Bot 降级隔离与管理 Bot 运行期瞬断/致命鉴权恢复，且必须以真实 Gateway `READY`/`RESUMED`（而非仅 REST 验身）作为恢复完成门禁。
5. **已评估的社区方案**：`capt-marbles` 与 `mvanhorn` 均为单 Bot；`michaltakac` 无多 Bot 监管器；均不可复用。
6. **最小实现方式**：导出可测试的 `BotSupervisor`、`runCliStart`、`runSelfCheck`、`runVerifyBindings`；Round 4 新增 `gatewayReadyTimeoutMs`（默认 `15_000` ms），在 `retryDegradedBot`/`recoverManagementBot` 中先 REST 验身（此时保持非 `online`、0 回调、0 `management_bot_recovered` 日志），启动新会话并等待 `session.waitForReady(gatewayReadyTimeoutMs)`，严格仅在当前会话代次确认 `READY` 或 `RESUMED` 后才切 `online`、调用一次 `handleBotReconnect` 并记录 `management_bot_recovered`/`agent_bot_recovered`；致命关闭隔离为 `attention` + `reconnectSuppressed: true`（0 自动重连），非致命关闭或超时清理会话并返回 `recovered: false` 安排有界退避；`runPollTick()` 在管理 Bot 健康时自动调用 `recoverPendingTaskCreations()` 与 `recoverIncompleteInboundEvents()`；复用 `src/discord-client.ts` 的 `collectSecretValues`/`findDuplicateBotTokenRole`。
7. **上游未来支持后如何移除**：当上游原生覆盖全部多 Bot 缺口并停用 P4 适配层后，随 `src/` 与 LaunchAgent 一并移除。

#### 模块 13：`src/types.ts`（938 LOC）与 `src/index.ts`（12 LOC）（共享契约类型定义与模块导出入口）
1. **对应需求**：为 `src/**` 与离线回归测试套件提供面向 Paperclip `v2026.1221.0` 公开 REST（含精确 `ExecutionState` 字段）、Discord v10（含 Deferred ACK 与 `GatewayReadyResult`）、5 态唤醒 / `activePauseHold` / `ManagementBotHealth` / 租约 / `SlashTaskRecoveryPayload` / `DelegatedChildTaskRecord` / `DiscussRoundDispatchRecord` 的编译期强类型契约与统一导出。
2. **已验证的上游版本**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`），核验日 `2026-12-25`。
3. **上游已有功能**：上游内部类型位于 `@paperclipai/shared`（见 §6.1，因打包 `9.36 MB` / `three@0.185.1` 且缺 Board 端契约暂未直接依赖）。
4. **可复现的真实缺口**：独立适配层各拆分模块及离线测试夹具需要零运行时开销的统一类型契约与入口导出。
5. **已评估的社区方案**：`@paperclipai/shared@2026.1221.0` 过重且缺 Board 控制面类型（详见 §6.1）；Discord 协议底层枚举/路由已复用 `discord-api-types@0.38.55`。
6. **最小实现方式**：`src/types.ts` 仅含纯编译期 TypeScript 类型接口（Round 4 新增 `GatewayReadyResult`、`SlashTaskRecoveryPayload`、上游 `ExecutionState.{completedStageIds,lastDecisionId,lastDecisionOutcome}`、`lastRestScannedDiscordMessageId`、`interactionPayloadJson`，并删除无调用死类型 `BotFaultEvent`）；`src/index.ts` 仅 12 行纯 barrel 重导出。
7. **上游未来支持后如何移除**：当上游发布轻量 Board 契约包或整体替代 P4 适配层并验证 A01–A11 全绿后，随 `src/` 一并删除。

---

## 7. 复用验收对照表（A01–A11：原生 `v2026.1221.0` vs 最小 P4 适配层）

> **诚实口径声明**：下表「离线有限场景补齐」仅代表在受控无凭据 Vitest / 模拟与线协议契约测试中的可回放验证，**绝不等同于真实 Discord / Paperclip / Runner / macOS 端到端通过**。

| 编号 | 验收场景 | 原生 Paperclip `v2026.1221.0` 覆盖状态与已证实差距 | 最小 P4 适配层补齐状态（离线有限场景） | 真实环境联调状态 | 上游覆盖后移除条件 |
| --- | --- | --- | --- | --- | --- |
| **A01** | 两任务交错发言 + 子任务回报不串线 | **未满足**：`resolveChatOriginPublicationBindings` 强制 `same_agent` 且同 `issueId`（`#25170`/`#13591`），跨 Agent 与子任务评论无法回原串 | **离线有限场景已补齐**：`thread_bindings` 多对一映射 + 祖先链/同公司/同项目校验 + 原作者 Bot Token 独立发布 + 原生子任务委派回流 | **UNTESTED LIVE**（缺真实 4 Bot 与真实 Paperclip 实例） | 上游修复 `#25170`/`#13591` 并支持共享串多 Bot 路由后禁用适配层重跑 A01 |
| **A02** | 乱序、重复回放与最终内容一致 | **部分满足**：单端点幂等与保序存在；缺跨端点去重、无源评论撤回（`deletedAt`）同步、删锚 CTE 返回 `[]` | **离线有限场景已补齐（含 P1-02 修复）**：连续正序分页原子推进游标 + 非推进尾扫 + 删锚连续恢复 + `deletedAt` 撤回/残余风险幂等告警 | **UNTESTED LIVE**（缺真实 Discord 乱序事件） | 上游补齐跨端点去重、分页恢复与评论删除撤回同步后重跑 A02 |
| **A03** | 串内追问 + Bot/Webhook 引用不互答循环 | **基本满足（单 Bot）**：原生丢弃 `author.bot` 与系统消息；但 `webhookId` 未独立校验且引用自动提及漏过滤 | **离线有限场景已补齐**：显式过滤 `author.bot`、`webhook_id`、`system`、自回声及 `referenced_message.author`，`409 stale_reply_cursor` 刷新重试 | **UNTESTED LIVE**（缺真实 Webhook 与多 Bot 客户端） | 上游在 `@chat-adapter/discord` 补 `ignoreRepliedUser` 与 `webhookId` 检查后重跑 A03 |
| **A04** | 访客拦截、跨频道隔离、密钥遮盖、禁群体通知 | **部分满足**：有频道白名单与脱敏；缺 `postMessage`/`editMessage` 的 `allowed_mentions: { parse: [] }`，且默认 `allowUnlinkedPeople: true` | **离线有限场景已补齐（含 R3-04 / R3-10 修复）**：硬校验 guild/channel/human 白名单、三入口统一实时项目范围守卫（迁移跨项目/跨公司拦截，查询瞬时失败闭合重试）、对外公开错误固定模板 + `err-<8hex>`（绝不透传后端原始诊断）、内部脱敏审计、所有 POST/PATCH/交互回调强制 `allowed_mentions: { parse: [] }` | **UNTESTED LIVE**（缺真实 Discord 角色/访客账号验证） | 上游全路径补 `allowed_mentions: { parse: [] }` 且默认拒绝未链接用户后重跑 A04 |
| **A05** | 断网补齐、429 `Retry-After`、发送不明核对、重启恢复 | **部分满足**：原生支持 `429 Retry-After` 与 `delivery_unknown` 隔离；缺入站 REST 历史回补、缺模糊发送自动比对告警、长文改附件 | **离线有限场景已补齐（含 P1-02 / R2-02 / R2-05 / R3-05 / R3-07 / R3-08 / R3-11 修复）**：`@discordjs/rest` 限流 + Outbox 分道退避、`[pdt:<tag>]` 查证、>500 出站连续分页与断页重启续拉、分离 REST 扫描游标与 Gateway 实时进度防漏断线消息、`/task` 分步持久资源 ID 零孤儿重启恢复、全分页且仅认有效共享回复的讨论对账与不确定保待办、≤2000 字无附件分片 | **UNTESTED LIVE**（缺真实 429 桶、断网、锁屏、休眠、冷重启） | 上游补齐 Discord REST 多页分离游标入站回补、`delivery_unknown` 自查告警与纯文本拆分后重跑 A05 |
| **A06** | 审查两轮返工，第三次达上限转人工 | **核心原生满足（受 `#22494` 影响）**：`executionPolicy` 原生支持 `maxReviewRounds=3` 与 3 次升级（保持 `status: "pending"` / `currentStageType: "review"`）；但需非空人类责任人且 Native Runner 审查者打回遇 `#22494` `409` | **复用原生 + 离线有限场景护栏（含 P1-04/P1-05/R2-04/R2-05/R3-06/R3-07/R3-08/R3-11 修复）**：`/task develop` 分段落盘与策略回读未核验禁提升、3 轮升级护栏、多参与者无覆写唤醒与委派子任务查询瞬时失败防重复创建、`/pause`/`/resume`/`/status` 3 秒内 Deferred ACK 与祖先挂起/`wakeFailures` 诚实报告、两轮讨论全分页可分享对账与中断恢复；审查者配置 `codex_local` legacy 规避 `#22494` | **UNTESTED LIVE**（缺真实 Codex/Antigravity 跑通 3 轮） | 上游修复 `#22494` 后可将审查者切回 `paperclip_runner`，无需再保留额外护栏 |
| **A07** | 审批过期/重放/错人/改 SHA 拦截与零越权 | **未满足（受 `#25976` 影响）**：Discord 无 `request_confirmation` 按钮、无 SHA/已审版本/TTL 绑定、Web UI 审批死锁（`#25976`） | **离线有限场景已补齐（含 P1-03 / R2-01 / R2-04 / R3-01 / R3-02 / R3-03 修复）**：严格区分正式根开发交接（`base_sha`+`head_sha`）与普通讨论/子任务评论；强制绑定经正式批准证据（含 `completedStageIds`/`lastDecisionOutcome` 与拒否/未审闲聊校验）的 `reviewedHeadSha`；早退前与点击前均实时检测交接/批准撤回并原子清状态作废旧卡；点击前实时重拉全量根评论校验最新未删交接与正式批准（读取失败/截断闭合拒绝 `live_evidence_unavailable`），坚持携带 `expectedExecutionStageId`+`expectedExecutionStageAttemptId`；慢后端 3 秒内先发 Deferred ACK；默认无冒签降级，不授 push/deploy | **UNTESTED LIVE**（缺真实 Discord 交互按钮与人类凭证实测） | 上游修复 `#25976` 并为 Discord 提供绑定已审 SHA/TTL 的原生人类确认流后重跑 A07 |
| **A08** | Muse 默认关闭、就绪门禁与撤权/停机分账 | **核心协议原生满足（实验未联调）**：原生具 OAuth/readiness/revoke/attest；但存在 `#21115`/`#23504` 且无 Discord 简报脱敏门禁 | **复用原生 + 离线有限场景门禁（含 R3-10 `204`/`null` 空体防护）**：默认关闭、双开关+裸 HTTPS+`receiverContactAt`+`verifiedReplyAt` 联检、阻断源码/密钥、分账记录 `externalStopConfirmed: false`（真实启用前须先按 §3.2 对齐 `.strict()` 写载荷） | **UNTESTED LIVE**（无公网 HTTPS、无真实个人 Muse 账号） | 上游 Muse 退出实验并修复 `#21115`/`#23504` 后移除外层门禁并重跑 A08 |
| **A09** | 四客户端乱序重复到达 + 空正文先到 + 串内单 `@Codex` | **未满足**：去重含 `endpointId`（双提及建 2 单）、空正文写入占位词、串内 `@Codex` 唤醒全部绑定 Bot、引用与角色泄漏 | **离线有限场景已补齐（含 P1-01/P1-04/R2-03/R3-06 修复）**：并发 `Promise.allSettled` 单飞归并 + SQLite 持久执行租约（1 任务/1 串/0 拒绝）+ 中途崩溃续跑 + 空正文不抢占 + 串内单 `@Codex` 严格按已核验委派映射定向唤醒（且瞬时查询失败保留映射待重试，绝不创建重复子任务或误唤醒无关子任务） | **UNTESTED LIVE**（缺真实 4 Gateway 客户端并发到达） | 上游实现全局并发去重、空内容保护与精确委派 `@Bot` 路由后重跑 A09 |
| **A10** | 真实四 Bot `author.id` 核身与防伪造 | **部分满足**：单端点启动核身与防正文伪造已原生具备；共享串无法由非开串 Bot 本人发帖 | **离线有限场景已补齐**：启动交叉校验 4 应用 `/users/@me` 与 `/oauth2/applications/@me`；按 `authorAgentId` 用对应 Bot Token 发帖；仅 Paperclip Bot 处理审批 | **UNTESTED LIVE**（缺真实 4 Discord App 同串消息抓包） | 上游支持共享串多 Bot 独立发帖后重跑 A10 |
| **A11** | 单 Bot 断线隔离、恢复原作者补发、拦截错绑 | **部分满足**：原生具备单端点隔离与恢复补发；缺管理 Bot 告警、缺共享串非开串队列、缺唯一 `assignedAgentId` | **离线有限场景已补齐（含 P1-06 / R2-06 / R3-09 修复）**：启动期身份冲突/管理 Bot 失效硬拒绝 vs 单 Agent Bot 临时 5xx/401 降级隔离、Paperclip Bot 告警、运行期管理 Bot 恢复严格经当前会话 Gateway `READY`/`RESUMED` 门禁确认（`gatewayReadyTimeoutMs` 超时与致命 `4004`/`4014` 绝不提前置 `online` 或触发回补/成功日志；过期交互回调 `401` 不误触发 `authFailed`）、健康态 `runPollTick()` 自动建单与入站自愈、回调异常零未捕获拒绝 | **UNTESTED LIVE**（缺真实单 Bot 与管理 Bot 断网/令牌轮换演练） | 上游补齐管理 Bot 告警/受控恢复、共享串多队列与唯一索引后重跑 A11 |
