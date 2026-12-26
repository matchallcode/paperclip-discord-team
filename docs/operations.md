# 部署、运维与真机联调手册

> **适用基线**：Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）+ 本仓库最小单写 P4 适配层（基于官方模块化 Discord SDK：`@discordjs/rest@2.6.3`、`@discordjs/ws@2.0.4`、`discord-api-types@0.38.55` + Node 24 原生 `node:sqlite`）。  
> **安全红线**：本地回环连接优先；绝不触碰宿主机既有服务、网络配置或系统代理；严禁配置 macOS 自动登录或授予 Discord `Administrator` 权限；严禁将真实 Token、私钥或个人机器路径写入公开仓库或粘贴进聊天窗口。

## 第五轮恢复与升级注意事项

- 升级前在服务停写后对本地桥接 SQLite 做一致性备份。旧委派表会迁移以容纳尚未获得子任务 ID 的创建意图。回退旧程序前恢复对应备份，先核对备份之后的远端副作用。
- `needs_manual_recovery` 表示旧记录身份不完整或目标发生变化。核对原组织、项目、仓库、频道及发起者后处理，禁止直接按当前项目别名重放。
- 委派停在 `creating` 或返回 `unconfirmed` 时先查服务端唯一标记、实际子任务和运行记录。未证实执行时不要报告已启动，不要删除意图强制重建。已指派的 todo 子任务可能由上游异步唤醒。
- 发送前的项目和父链检查增加了 API 读取次数。验证限流时要包含批量发送、跨页同步和删除回退。查询暂时失败保留待核对状态。只有当前管理会话完成握手才可确认恢复。

---

## 1. 运行时依赖、单写入者边界与前置检查

### 1.1 运行时依赖说明（经 Codex Round 1 复用复审更新）
- **Discord 协议层直接复用官方模块化 SDK**（仅 3 个锁定直接依赖、+13 个传递依赖，零 C++ 编译、无完整 `discord.js` 实体缓存膨胀）：
  - `@discordjs/rest@2.6.3`（Apache-2.0，与 Paperclip `v2026.1221.0` 锁文件同版）
  - `@discordjs/ws@2.0.4`（Apache-2.0，稳定 v2，每 Bot 独立 `Map<number, SessionInfo>` 会话存储）
  - `discord-api-types@0.38.55`（MIT，与 Paperclip `v2026.1221.0` 锁文件同版）
- **本地桥接状态存储**：直接复用 Node 24 内置 `node:sqlite`（`DatabaseSync`），零外部数据库进程，支持向后兼容原地 Schema 迁移。
- **离线冻结安装**：在已有本机 pnpm store 缓存的隔离环境下可直接执行：
  ```bash
  pnpm install --offline --frozen-lockfile
  ```
  常规联网环境执行 `pnpm install --frozen-lockfile`。

### 1.2 单写入者边界与前置检查
在未打补丁的 Paperclip `v2026.1221.0` 上运行本最小 P4 适配层时，**必须遵守单写入者铁律**：

1. **停用共享频道上的原生 Discord 端点**：在用于四 Bot 同串协作的那个私有文字频道中，**不要**同时启用 Paperclip 原生 Discord 端点（若此前已在同一服务器/频道配置过原生连接，请先暂停或移除该频道资源绑定），否则会导致 A09 双建单、4 套重复 `/paperclip` 命令及重复发帖。
2. **仅使用普通文字频道 + Thread**：不要使用 Discord Forum 频道（上游 `#22531` 未支持且本方案设计基于单个受限文字频道内的普通讨论串）。
3. **禁止手动触发 `chat_sdk` 健康检查**：受上游 [`#22162`](https://github.com/paperclipai/paperclip/issues/22162) 影响，不要调用 `POST /api/tool-connections/:id/health-check`，否则会将原生端点永久标成 `healthStatus: "error"`。
4. **先跑离线基线校验**：在接触任何真实凭据前，可先运行：
   - 本仓库离线回归与类型检查：`pnpm typecheck && pnpm test`
   - 上游 `v2026.1221.0` 官方 Discord 离线测试基线：`./scripts/verify-upstream-baseline.sh`

---

## 2. 四个独立 Discord 应用的最小权限矩阵（严禁 Administrator）

必须在 Discord Developer Portal 创建 **4 个独立 Application**（4 个独立 `applicationId`、4 个独立 `botUserId`、4 个独立 Bot Token）。Muse 未启用时仅启动前三个，但配置校验仍要求全部 ID 与 Token 环境变量名互不重复。

| 权限 / 能力 | Paperclip（管理 Bot） | Codex（执行/审查 Bot） | Antigravity（开发 Bot） | Muse（可选外部研究，默认禁用） | 说明 |
| --- | --- | --- | --- | --- | --- |
| **OAuth2 Scopes** | `bot`, `applications.commands` | `bot` | `bot` | `bot` | **只有 Paperclip Bot** 注册斜杠命令（`/task` `/status` `/pause` `/resume` `/note`） |
| `View Channel` | **需要** | **需要** | **需要** | **需要**（启用时） | 仅授予目标私有协作频道的显式角色权限 |
| `Read Message History` | **需要** | **需要** | **需要** | **需要**（启用时） | Paperclip Bot 用于断线入站多页回补与 `delivery_unknown` 来源指纹核查 |
| `Send Messages` | **需要** | **不需要** | **不需要** | **不需要** | 仅管理 Bot 在父频道发送引导/系统卡 |
| `Create Public Threads`（或仅限本频道 `Create Private Threads`） | **需要** | **不需要** | **不需要** | **不需要** | 仅管理 Bot 创建任务讨论串 |
| `Send Messages in Threads` | **需要** | **需要** | **需要** | **需要**（启用时） | 各 Agent Bot 仅用**本人 Token**在已建讨论串发送本人 `[share]` 评论 |
| `Embed Links` | 可选（用于审批/状态卡，正文始终保留纯文本防 `#23717`） | **不需要** | **不需要** | **不需要** | 首版严禁 `Attach Files` 外发附件 |
| `Message Content Intent`（Privileged） | **推荐开启**（`hasMessageContentIntent: true`） | **关闭**（`false`） | **关闭**（`false`） | **关闭**（`false`） | 仅管理 Bot 读取自由文本；若无法开启，设为 `false` 并用 `/note` 替代自由文本追问 |
| `Server Members` / `Presence` Intent | **关闭** | **关闭** | **关闭** | **关闭** | 无需额外特权 Intent |
| `Administrator` / `Manage Server` / `Manage Roles` / `Manage Channels` / `Manage Webhooks` / `Mention Everyone` / `Kick/Ban` | **严禁** | **严禁** | **严禁** | **严禁** | 所有出站 POST/PATCH/交互回调均强制 `allowed_mentions: { parse: [] }` |

### 私有频道前置权限检查清单
- 确认目标文字频道中 `@everyone` 的 `View Channel` 为 **拒绝（✗）**。
- 仅向授权人类账号（对应 `discord.allowedHumanDiscordUserIds`）与上述启用的 Bot 开放该频道。
- 确认频道内不存在未登记的第三方机器人或 Webhook。

---

## 3. macOS 隔离部署步骤（不触碰既有服务与代理）

### 步骤 1：准备隔离 Paperclip 实例与测试仓库
1. 为测试单独准备一个空白或独立隔离的 Git 仓库（例如 `/path/to/isolated-demo-repo`），不要直接对着重要生产仓库首次联调。
2. 在独立数据目录与独立回环端口（默认 `http://127.0.0.1:3100`）启动官方 Paperclip `v2026.1221.0`，保持原有宿主机服务、环境变量与系统网络代理原状。
3. 在 Paperclip 中为目标公司创建**受限范围**的 `pcp_board_*` API Key（仅限目标 `companyId`），不要复用全局超管密钥。

### 步骤 2：配置 Paperclip Agent 与角色提示词（含 `#22494` / `#27106` 缓解）
参照 [configs/paperclip-agents.example.json](../configs/paperclip-agents.example.json) 与 [prompts/](../prompts/) 在 Paperclip 控制台创建 Agent：

- **Antigravity 开发者**（提示词：[prompts/antigravity-dev.md](../prompts/antigravity-dev.md)）：
  - 本机先执行 `paperclipai runtime setup antigravity` 安装固定版本 `agy acp 1.5.19`，再完成 Google Antigravity sign-in（或配置付费 `GEMINI_API_KEY`）。
  - `adapterType: "paperclip_runner"`，`adapterConfig: { provider: "acpx", acpxAgent: "antigravity", model: "<精确模型 ID>", lifecycleMode: "per_turn" }`。
  - 规避 [`#27106`](https://github.com/paperclipai/paperclip/pull/27106)：不要给 Antigravity 绑定超过 50 字符（含 `mcp_paperclip_` 前缀）的连接应用 MCP 工具；保持 `enableAntigravitySwarm` 关闭。
- **Codex 独立审查者**（提示词：[prompts/codex-review.md](../prompts/codex-review.md)）：
  - **关键缓解（[`#22494`](https://github.com/paperclipai/paperclip/issues/22494)）**：在 Paperclip `v2026.1221.0` 中，Native `paperclip_runner` 审查者调 `PATCH { status: "in_progress", comment }` 退回修改或批准非终态阶段会触发 `409 native_run_status_reported_by_finish`。在官方修复前，**审查者必须配置为 `adapterType: "codex_local"` 且 `adapterConfig.runner = "legacy"`**。
  - 若需要让 Codex 担任开发者角色（与 Antigravity 互换），开发者 Agent 可使用 `adapterType: "paperclip_runner"`（`provider: "codex"`, `codexPermissionMode: "never"`）。
- **讨论参与者提示词**：将 [prompts/discuss-participant.md](../prompts/discuss-participant.md) 的只读、两轮与 `[share]` 约定纳入参与者系统提示。
- **人类责任人非空核查**：确认创建任务的 Board 身份或目标项目默认拥有非空的 `responsibleUserId` / `createdByUserId`，以确保 A06 第 3 次连续打回正确升级给人类而不会回弹执行者。

### 步骤 3：准备本地配置与受限环境变量
```bash
mkdir -p .local/logs
cp .env.example .local/.env
chmod 600 .local/.env
cp configs/paperclip-team.example.json .local/paperclip-team.json
chmod 600 .local/paperclip-team.json
```

编辑 `.local/.env` 填入受限凭据（**严禁把真实 Token 发到聊天、日志或 Git**），编辑 `.local/paperclip-team.json` 替换：
- `discord.guildId`、`discord.parentChannelId`、`discord.allowedHumanDiscordUserIds`、`discord.humanUserMap`
- `bots.{paperclip,codex,antigravity,muse}` 各自的 `applicationId`、`botUserId`、`paperclipAgentId`（全部须为 17–20 位雪花 ID 且全局唯一）
- `projects.<alias>` 下的 `companyId`、`projectId`、`repoAlias`、`allowedAgentIds`、`defaultDeveloperAgentId`、`defaultReviewerAgentId`（项目别名仅允许字母/数字/`._-`，严禁路径或 URL）

### 步骤 4：自检、绑定验身与前台试运行
```bash
pnpm install --frozen-lockfile # 离线缓存环境使用 pnpm install --offline --frozen-lockfile

# 1. 静态配置与环境变量名自检（只报告缺失变量名和结构错误，绝不打印任何 Token 值）
set -a; source .local/.env; set +a
pnpm self-check -- --config .local/paperclip-team.json

# 2. 在线核对全部已启用 Discord 应用身份（校验静态配置/环境变量 + Discord /users/@me 与 /oauth2/applications/@me，不探测 Paperclip 回环）
pnpm verify-bindings -- --config .local/paperclip-team.json

# 3. 前台启动试运行（通过 BotSupervisor 启动四 Bot 独立连接与故障隔离恢复，连接本地 Paperclip 回环并执行启动对账）
pnpm start -- --config .local/paperclip-team.json
```

#### 单 Bot 启动降级、Paperclip 管理 Bot 运行期受控恢复（Gateway `READY`/`RESUMED` 门禁）与稳态轮询自愈（P1-06 / R2-06 / R3-09）
`pnpm start` 内置 `BotSupervisor`，严格区分**启动期身份冲突（硬拒绝）**、**单 Agent Bot 暂时故障（局部隔离降级）**与**Paperclip 管理 Bot 运行期降级与受控恢复**，并在 Round 4 新增 **Gateway `READY`/`RESUMED` 严格就绪门禁**与**稳态轮询自愈**：

| 故障类型 / 阶段 | 判定条件 | `BotSupervisor` 行为 |
| --- | --- | --- |
| **启动硬拒绝（Hard Fatal，直接退出）** | 重复 Bot Token；重复 `botUserId`/`applicationId`/`paperclipAgentId`；`/users/@me.id` 或 `/oauth2/applications/@me.id` 与配置不符；非 Bot 人类 Token（`bot === false`）；或 **Paperclip 管理 Bot** 本身在启动阶段验身失败 | 立即拒绝启动并打印脱敏错误（绝不回显 Token），防止身份错位或冒名发帖。 |
| **单 Agent Bot 降级隔离（Graceful Degradation）** | `codex`、`antigravity`（或启用后的 `muse`）在启动或运行期遇 5xx/429/网络超时（`disconnected`）或 401/403/`4004` 令牌失效（`attention`） | **不中断启动，不拖垮其他健康 Bot**；Paperclip 管理 Bot 向协作频道发出脱敏告警；故障 Agent 的待发 `[share]` 评论滞留于其专属 Outbox 队列（绝不由其他 Bot 代发）；后台按有界指数退避自动触发单 Bot 重试，仅在新会话确认 `READY`/`RESUMED` 后排空该 Bot 队列。 |
| **Paperclip 管理 Bot 运行期瞬断（Transient Disconnect）** | 运行期间 Paperclip 管理 Bot 遭遇非致命 Gateway 断开（如 `Closed(1006)`）或临时网络/503 错误 | `getManagementHealth()` 返回 `{ status: "disconnected", degraded: true, authFailed: false, reconnectSuppressed: false }`；写入脱敏日志与审计 `management_bot_degraded`；**所有健康 Agent Bot 保持在线不受影响**；后台按有界指数退避自动重试（`hasPendingRecovery("paperclip") === true`）。 |
| **Paperclip 管理 Bot 运行期致命认证/Intent 故障（Fatal Auth / Intents）** | 运行期间 Paperclip 管理 Bot 遭遇致命 Gateway 关闭码（`4004`、`4010`–`4014`）或 Bot 鉴权 REST `401`（注：带 `treat401AsBotAuthFailure: false` 的交互首次回调与带 `auth: false` 的 Webhook 原回复编辑遇过期 `401` 绝不会误触发此状态） | `getManagementHealth()` 返回 `{ status: "attention", degraded: true, authFailed: true, reconnectSuppressed: true }`；立即停用故障 Gateway 会话并撤除自动重连定时器（**`hasPendingRecovery("paperclip") === false`，严禁对无效凭据死循环重连**）；写入脱敏日志与审计 `management_bot_auth_failed`；**所有健康 Agent Bot 保持在线与运行不受冲击**。 |
| **Paperclip 管理 Bot 受控恢复与 Gateway `READY`/`RESUMED` 门禁（R3-09）** | 运维在 Discord Developer Portal 轮换有效 Token（或补齐 Gateway Intents）并更新 `.local/.env` 后触发 `recoverManagementBot({ token })` / `retryDegradedBot("paperclip", { updatedToken })` 或重启服务 | 1）强制校验新 Token 非空且未与其他 Bot 重复；<br>2）在线验身 `/users/@me` 与 `/oauth2/applications/@me`——**REST 验身通过后绝不提前置为 `online`、不调用 `handleBotReconnect`、不写 `management_bot_recovered` 日志**；<br>3）启动新 Gateway 会话并等待 `session.waitForReady(gatewayReadyTimeoutMs)`（默认 **`15_000` ms**，可通过 `BotSupervisorOptions.gatewayReadyTimeoutMs` / `RunCliStartOptions.gatewayReadyTimeoutMs` 配置）；<br>4）**仅当当前会话代次真实收到 `READY` 或 `RESUMED` 事件**后，才将状态切回 `online`、清除 `degraded`/`authFailed`/`reconnectSuppressed`、通过 `pendingRecoverySessions` + `recoveryEpoch` 保证仅执行**一次** `handleBotReconnect("paperclip")`（入站回补与队列排空）并写入 `management_bot_recovered`；<br>5）若就绪前发生致命关闭（如延迟 `4004`/`4014`）：立停会话、返回 `{ recovered: false }`、保持 `attention` + `reconnectSuppressed: true`（0 自动重连、0 `handleBotReconnect`、0 `management_bot_recovered`）；<br>6）若超过 `gatewayReadyTimeoutMs` 仍未就绪（`gateway_ready_timeout`）或遇非致命关闭：立即清理挂起会话、返回 `{ recovered: false }`、保持非 `online`（`disconnected`）、0 `handleBotReconnect` / 0 `management_bot_recovered`，并安排有界指数退避重试。 |
| **稳态轮询自动自愈（`runPollTick()`）与分离入站游标（R3-05 / R3-09 / R3-11）** | Paperclip 管理 Bot 处于健康运行期，但上游 Paperclip 曾出现瞬时超时/503 | `BotSupervisor.runPollTick()` 在管理 Bot 健康时自动隔离执行 `recoverPendingTaskCreations()` 与 `recoverIncompleteInboundEvents()`（无前者时回退 `backfillInboundThreads()`），使稳态期间因瞬时 Paperclip 故障滞留的 `/task` 建单与串内消息无需重启或 Gateway 重连即可自愈；入站回补严格基于独立持久化游标 `last_rest_scanned_discord_message_id`（绝不被实时 Gateway `last_inbound_discord_message_id` 越过）。 |
| **运行期回调异常隔离** | 任一 Bot 的 Gateway 事件回调抛出同步或异步异常 | `DiscordGatewaySession` 以 `invokeSafe` 局部捕获全部回调异常（零 `unhandledRejection`），不会崩溃主进程或拖垮其余 Bot。 |

#### Discord 原生 Deferred ACK 交互时限、公开错误关联 ID（`err-<8hex>`）与内部 `audit_log` 排障（R2-04 / R3-10）
Discord 要求所有斜杠命令与按钮交互必须在 **3 秒内** 发出首次确认，否则手机端与桌面端都会提示“此交互失败”。同时，非临时（频道公开）错误回复绝不允许透传 Paperclip 后端原始诊断文本。本适配层严格执行如下链路：
1. **3 秒内先行 Deferred ACK（`type: 5`）**：对于 `/task`、`/status`、`/pause`、`/resume`、`/note` 以及审批/退回按钮点击，`ApprovalWorkflow.respondWithDeferredAck` 在发起任何 Paperclip、Muse 或线程网络 I/O **之前**，立即向 `/interactions/{id}/{token}/callback` 发送 `InteractionResponseType.DeferredChannelMessageWithSource`（`type: 5`）；纯本地快速拒绝仍即时返回。
2. **公开错误固定模板 + 关联 ID（`err-<8hex>`，R3-10）**：当后端抛出异常或超时（包括 `PaperclipApiError` 携带的原始诊断 `detail`），公开 Discord 回复与讨论失败播报**绝不插值 `err.message` 或 `detail`**，统一由 `formatPublicBackendError(correlationId)` 输出固定安全中文模板（含 8 位十六进制关联编号，如 `关联编号：err-a1b2c3d4`），确保任何未授权群组成员都无法在公开频道读取后端内部错误细节。
3. **运维按 `err-<8hex>` 查 `audit_log` 流程**：需要排查失败根因时，运维仅在本机受限终端查询本地 SQLite 的 `audit_log` 表（内部已由 `formatSafeInternalError` 剥离全部密钥与交互/Webhook URL 令牌并限长 500 字符），**严禁把原始诊断详情再粘贴回公开 Discord 频道**：
   ```bash
   sqlite3 .local/paperclip-discord-team.sqlite \
     "SELECT id, created_at, action, outcome, detail_json FROM audit_log WHERE detail_json LIKE '%err-<8hex>%' ORDER BY id DESC LIMIT 10;"
   ```
4. **路径令牌脱敏与过期交互 `401` 隔离**：`sanitizeDiscordPath` 与 `sanitizeDiscordErrorText` 将 `/interactions/<id>/<token>` 与 `/webhooks/<appId>/<token>` 统一遮盖为 `[REDACTED]`；`respondToInteraction`（`treat401AsBotAuthFailure: false`）与 `editOriginalInteractionResponse`（`auth: false`）遇过期交互令牌 `401` 均归类为 `permanent` 交互过期，绝不误触发 Paperclip Bot Token `authFailed`。

### 步骤 5：上游已知缺陷与 `/pause` · `/resume` 运维绕过说明

#### A. `#14819` 自托管身份映射确认链接绕过
如同时使用 Paperclip 原生 `chat_identity_links` 并遇到 `/chat-identity/confirm?token=...` 重定向至 `/CHAT-IDENTITY/apps`（"Organization not found"），请使用**已登录目标人类账号的浏览器或认证会话**直接向回环实例提交确认 API：
```bash
curl -X POST "http://127.0.0.1:3100/api/chat-identity-links/confirm" \
  -H "Content-Type: application/json" \
  -b "<your-authenticated-session-cookie>" \
  -d '{"token":"<one-time-confirm-token>"}'
```

#### B. 正式开发交接、正式审查证据、撤回作废、点击前实时复验与 `#25976` 人类验收缓解（R2-01 / R3-01 / R3-02 / R3-03，绝不冒签）
为防止子任务提交、未审闲聊、已撤回交接或审批前新版本绕过审查直达 `done`，适配层在**出站同步**与**按钮点击**两条路径强制执行四重闭环门禁：
1. **正式交接规范（仅认根任务指定开发者）**：仅在 `develop` 模式任务的**根任务**上，由**指定开发者 Agent**新发布的 `[share]` 评论中包含唯一明确的 `base_sha` 与 `head_sha`（7–40 位十六进制，支持 `base_sha=... head_sha=...` 或结构化 `Base SHA / Head SHA` / `kvLabels`；自动剥离围栏代码块、Markdown 引用块、引号摘录与 URL/多 SHA 对比）时，才原子登记为正式交接（`candidateBaseSha`、`candidateHeadSha`、`handoffCommentId`）。子任务评论、审查者引用、普通讨论以及历史旧评论重放**绝不会**改写根任务候选 SHA。
2. **正式审查批准证据要求（R3-03，严禁将闲聊或未审留言当成批准）**：
   - `reconcileReviewedHeadSha` 仅在同时满足以下全部条件时才绑定 `reviewedHeadSha`：
     1. 根任务处于活跃待审批阶段（`executionState.status === "pending"`、非空 `currentStageAttemptId`、`lastDecisionOutcome !== "changes_requested"`）；
     2. 生产 HTTP 路径要求 completedStageIds 覆盖前置 review，lastDecisionOutcome 为 approved，且 lastDecisionId 非空。
     3. 全量根任务评论读取完整（未发生分页截断 `truncated === false`）；
     4. 在任务活动中核实唯一匹配的 issue.updated，要求指定审查人、正式决策、当前审批阶段和尝试一致，发生在最新交接之后。同一运行的有效审查评论须指向唯一候选 SHA。发卡及点击都复查。活动无法读取、证据有歧义或被撤回时阻止审批，交由人工核查。旧格式识别函数只用于兼容，不参与审批授权。
   - 若同一次轮询批次内依次出现「旧版本 A → 批准 A → 新版本 B → 审查人闲聊/未审 B」，突发换版逻辑会直接作废旧阶段 attempt，保持 `reviewedHeadSha = null` 且不签发任何开放审批挑战。
3. **交接撤回与审查批准撤回即时作废（R3-02）**：
   - 出站同步（`processCommentPage` 与 `reconcileReviewedHeadSha` 的**同 attempt 早退检查之前**）与按钮点击都会实时复查 `handoffCommentId` 是否仍存在、未设置 `deletedAt` 墓碑且仍解析为当前 `candidateHeadSha`。一旦原交接被删除/撤回，`clearReviewedHandoffState(threadId, "handoff_retracted")` 会在单事务中清空 `candidateBaseSha`/`candidateHeadSha`/`handoffCommentId`/`reviewedHeadSha`/`reviewedStageAttemptId` 并作废所有开放审批挑战（`invalidated:handoff_retracted`）。
   - 同理，若指定审查者撤回其正式批准评论（`deletedAt != null`），或在点击时实时检测到 `lastDecisionOutcome === "changes_requested"`、缺失前置 `completedStageIds` 或无有效正式批准，无论是否先经轮询，适配层均会立即清空 `reviewedHeadSha`、作废全部开放审批挑战（`invalidated:review_approval_retracted`）并记审计 `review_approval_retracted_invalidated`，阻断点击。
4. **点击前实时拉取根评论核验、条件提交与 `#25976` 人类安全降级（R3-01）**：
   - 人类点击审批按钮时，`handleComponentInteraction` 在消费挑战或提交决定之前，**必须实时重新调用 `getIssue` 与全量正序 `listAllCommentsAscending`**。若实时评论查询失败或发生截断，**闭合拒绝（`live_evidence_unavailable`，零决定写入，任务绝不进入 `done`）**；若实时发现更新的正式根开发交接（换版 `sha_mismatch`）、原交接已撤回（`handoff_retracted`）或缺少有效正式审查批准（含同步清除 `reviewedHeadSha` 与作废挑战），立即清理/作废并拒绝批准。对于经 `/task` 指定初始 `head_sha` 且尚未绑定 `handoffCommentId` 的任务，点击同样实时拦截更新的正式开发交接与失效的正式审查批准，同时允许已获正式审查批准的初始版本正常验收。
   - 人类审批 `PATCH` 坚持携带上游 `FOR UPDATE` 行锁保护的 `expectedExecutionStageId` + `expectedExecutionStageAttemptId`（绝不混用仅限 `backlog -> todo` 的 `expectedStatusVersion`）。
   - 若 Paperclip `v2026.1221.0` Web UI 因 [`#25976`](https://github.com/paperclipai/paperclip/issues/25976) 缺失审批按钮或改状态报错 `422`，Paperclip Bot 默认采取**安全无冒签降级**：同时给出受认证 Paperclip 任务页 URL 与携带精确 `expectedExecutionStageId`、`expectedExecutionStageAttemptId` 的人类命令模板。人类核对完已审查的候选提交 `head SHA` 后，使用**本人已认证的个人凭据**（严禁使用 Bot 或共享管理员 Token）执行：
```bash
# 批准任务完成（仅标记任务验收通过，绝不自动 push/merge/deploy）
curl -X PATCH "http://127.0.0.1:3100/api/issues/<ISSUE_ID>" \
  -H "Authorization: Bearer ${PAPERCLIP_HUMAN_OWNER_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "status": "done",
    "comment": "[share]\n**结论**：人类验收通过候选提交 <HEAD_SHA>。\n**依据**：已复核审查记录与测试结果。\n**未验证项**：无。\n**下一步**：等待另行授权后再决定是否推送或发布。",
    "expectedExecutionStageId": "<STAGE_ID>",
    "expectedExecutionStageAttemptId": "<STAGE_ATTEMPT_ID>"
  }'

# 如需退回修改，将 status 改为 "in_progress" 并在 comment 写明退回理由
```

#### C. `/task` 分阶段零孤儿恢复（未核验禁止提升，R3-11）
为防止 `/task` 已创建 Discord 讨论串和 Paperclip `backlog` 任务后、在首次 `getIssue` 策略回读超时时丢失绑定并产生未追踪孤儿资源，`/task` 严格按持久化步骤推进：
1. **分步落盘资源 ID**：`/task` 经 `acquireInboundEventLease`（`targetKind: "slash_task"`、`messageId: "ix:<interactionId>"`）持久化完整 `interactionPayloadJson` 并使用确定性 `idempotencyKey: "slash-task:<interactionId>"`；创建讨论串与创建 `backlog` 任务后立即调用 `recordInboundArtifacts` 落盘 `createdThreadId` 与 `createdIssueId`。
2. **未核验严禁提升为 `todo`**：若 `getIssue` 回读超时/抛错或策略/人类责任人核验不通过，任务**严格停留在 `backlog`**（绝不调用 `promoteIssue`），事件租约保持 `"failed"`（绝不误标 `"completed"`），对外仅返回带 `err-<8hex>` 的固定安全错误提示。
3. **自动复用原讨论串与原 `backlog` 任务恢复**：服务重启执行 `recoverOnStartup()`（首位）或稳态健康执行 `BotSupervisor.runPollTick()` 时，自动调用 `ApprovalWorkflow.recoverPendingTaskCreations()`：
   - 重新核验发起人白名单与项目配置（若恢复前发起人已被移出白名单，事件标 `"ignored"` 且绝不提升任务）；
   - 直接复用已落盘的 `createdThreadId` 与 `createdIssueId`（**1 串、1 单、0 孤儿**）；
   - 重新 `getIssue` 核验 `executionPolicy` 与人类责任人：核验仍不合格则继续保持 `backlog`；核验通过后写入完整 `thread_bindings`，再按 `inbound_deliveries` 步级幂等完成 `backlog -> todo` 提升（`promote`）、初始唤醒（`wake:*`）与首帖播报（`announce`）。

#### D. `/pause` · `/resume` 祖先挂起、部分唤醒失败（`wakeFailures`）与 `409` 人工确认（P1-05）
1. **外部暂停与祖先挂起识别**：`/resume`（及 `/status`）会先查询 Paperclip `GET /api/issues/:id/tree-control/state` 读取 `activePauseHold.holdId`。
   - 即使暂停是在 Paperclip Web UI 直接发起（非 Discord `/pause` 触发），`/resume` 也能准确识别并解除。
   - 若返回 `isRoot: false`（表示当前任务因**祖先任务 `rootIssueId`** 暂停而被继承挂起），`/resume` 会自动对 `rootIssueId` 发起 `POST /api/issues/:rootIssueId/tree-holds/:holdId/release`，并在 Discord 回复中显式标注挂起来源于祖先任务。
2. **严格分列解除结果、`wakeFailures` 与运行确认状态**：
   - 当 Paperclip 解除接口返回非空 `wakeFailures` 时，适配层强制标记 **`wokeAgents = false`**，在回复中将「挂起已解除（`released: true`）」、「唤醒失败任务清单（`wakeFailures`）」与「尚未确认 Agent 实际进入运行态（`runningConfirmed: false`）」分开播报，**绝不误报“所有 Agent 已恢复运行”**。
   - 遇到 `wakeFailures` 时，操作员应先检查 Paperclip 对应任务与 Agent 额度/锁状态，确认无阻塞后再按需在 Paperclip 或 Discord 触发后续唤醒。
3. **`/resume` 遇到 `409`（未核实旧运行）时的手工确认**：
   若 `/pause` 期间远端运行在 1000ms 内未返回明确停止回执，`/resume` 会被 Paperclip 保护性拦截返回 `409`。操作员需先核实对应 Agent 进程已彻底结束，再调用：
   ```bash
   curl -X POST "http://127.0.0.1:3100/api/issues/<ISSUE_ID>/recovery-actions/confirm-run-stopped" \
     -H "Authorization: Bearer ${PAPERCLIP_BOARD_TOKEN}" \
     -H "Content-Type: application/json" \
     -d '{}'
   ```
   确认完成后再在 Discord 讨论串重新执行 `/resume`。

---

## 4. macOS LaunchAgent 常驻与重启语义边界

仅在首个里程碑前台验证通过且**获得机主显式授权**后，才手动安装用户级 LaunchAgent（本仓库不会自动安装或修改宿主机 launchd）。

模板位于 [configs/launchd/com.example.paperclip-discord-team.plist.example](../configs/launchd/com.example.paperclip-discord-team.plist.example)。使用前先执行 `pnpm build` 生成 `dist/cli.js`，再将模板中全部 `/path/to/...` 占位符替换为本机真实路径（例如 `/opt/homebrew/opt/node@24/bin/node` 与仓库实际路径）后手工部署：

```bash
pnpm build
cp configs/launchd/com.example.paperclip-discord-team.plist.example \
  ~/Library/LaunchAgents/com.example.paperclip-discord-team.plist
# 编辑上述副本，将 /path/to/... 替换为本机实际路径（绝不把真实 Token 写进 plist！）

launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.example.paperclip-discord-team.plist
launchctl print "gui/$(id -u)/com.example.paperclip-discord-team"
```

### 严格区分「登录后 GUI 会话恢复」与「未登录冷启动」

| 场景 | LaunchAgent 实际行为 | 运维与验收要求 |
| --- | --- | --- |
| **锁屏 / 休眠唤醒 / 断网重连**（同一已登录会话内） | 进程保持或按 `KeepAlive`（`SuccessfulExit=false`）在 15 秒退避后重启；重启后自动读 SQLite 游标、恢复未完成入站租约、检查 `delivery_unknown` 并通过 Discord REST 多页回补离线期间人类消息。 | 真机验收须分别测试锁屏、休眠唤醒与断网恢复三项。 |
| **重启后人类登录桌面（Logged-in GUI Session Recovery）** | `LimitLoadToSessionType = Aqua` + `RunAtLoad = true` 在人类输入密码进入桌面会话后自动拉起进程，执行启动对账与补发。 | **允许且推荐的恢复模式**；验收报告须明确标注「已登录恢复」。 |
| **断电/重启后停在登录界面（Unattended Cold Boot）** | **`~/Library/LaunchAgents` 不会启动**；且钥匙串锁定、依赖交互登录态的 Runner 凭据（如 Antigravity OAuth）不可用。 | **严禁**开启 macOS 自动登录、**严禁**改用 root `LaunchDaemon`、**严禁**放宽全盘权限或修改系统代理。验收报告须诚实标注冷启动需人类登录后恢复。 |

---

## 5. 停用、回滚与上游升级迁移流程

### 日常停用与彻底回滚
1. 在活跃任务的 Discord 讨论串执行 `/pause`，确认在途 Agent 已停止或记录远端状态。
2. 停止服务：
   - 前台运行：`Ctrl+C`（SIGINT/SIGTERM 优雅停止）。
   - LaunchAgent 托管：
     ```bash
     launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.example.paperclip-discord-team.plist
     rm -f ~/Library/LaunchAgents/com.example.paperclip-discord-team.plist
     ```
3. 校验 `.local/paperclip-discord-team.sqlite` 无未决告警后，如需彻底撤除适配层，仅需归档或删除 `.local/` 目录；Paperclip 中的所有任务、评论、执行策略与审计历史完好无损。

### 上游新版本覆盖缺口后的平滑退场（复用验收流程）
1. 在隔离测试实例升级 Paperclip，执行 `./scripts/verify-upstream-baseline.sh --ref <new-tag> --expected-sha ""` 核实新基线。
2. 先**完全停止**本 P4 适配层进程，避免双写冲突。
3. 按新版 Paperclip 文档在共享测试频道启用原生 Discord 端点。
4. 逐项重跑 `ACCEPTANCE.md` 的 **A01–A11**，将通过/未通过与新版本号/SHA 记录回 `docs/compatibility.md`。
5. 全部通过后彻底停用并删除不再需要的适配层模块；若仍有缺口，保持回滚到 P4 适配层并更新缺口记录。

---

## 6. Meta Muse Personal Agent 分阶段启用与撤权手册（A08）

> **默认关闭**：`configs/paperclip-team.example.json` 中 `muse.enabled: false` 且 `bots.muse.enabled: false`。未启用时，本地 Paperclip + Codex + Antigravity 三 Bot 协作完全不依赖公网入站，且不受 Muse 状态影响。

### 启用前置门禁（须全部完成并由人类显式签核）
1. **数据范围与计费知情**：
   - 仅允许下发**已脱敏的研究简报**，严禁携带源代码、配置文件、私有路径或凭据（由 `src/muse-gate.ts` 强制拦截，并配合 [prompts/muse-research.md](../prompts/muse-research.md)）。
   - 确认知悉 Paperclip 对 Muse 的 `usage` 与 `cost` 恒为 `null`（不可自动控制外部计费上限）。
2. **公网 HTTPS 与认证前置（严禁擅自改动宿主机全局网络/代理）**：
   - 将 Paperclip 部署模式切为 `authenticated`，确保操作员为非 viewer 成员。
   - 在已批准的网络边界上准备**裸 HTTPS 公网源**并配置 `PAPERCLIP_PUBLIC_URL`（例如 `https://paperclip.example.com`，禁止包含路径、查询参数或 `user:pass@`）。
3. **开启双实验开关**：
   - 在 Paperclip 服务端同时开启 `enableMuse: true` 与 `enableNativeRunner: true`；
   - 在 `.local/paperclip-team.json` 中同步将 `paperclip.deploymentMode` 设为 `"authenticated"`、`paperclip.publicBaseUrl` 设为该裸 HTTPS 源、`muse.enabled: true`、`muse.requireVerifiedReply: true`、`muse.enableMuseFlag: true`、`muse.enableNativeRunnerFlag: true`、`bots.muse.enabled: true`，并在 `.local/.env` 填入独立的 `DISCORD_BOT_TOKEN_MUSE`。
4. **配对、接收器检测与真实后台回复验证**：
   - 通过 `POST /api/companies/:companyId/agents/:agentId/muse-binding` 创建绑定并按 Paperclip 指南完成 OAuth2 PKCE 配对与 `detector.sh` / `client.py` 接入；
   - 通过 `GET /api/companies/:companyId/agents/:agentId/muse-binding` 与 `POST .../verify` 核实同时满足：
     - `status === "ready"`
     - `receiverContactAt != null`（接收器信号已到达）
     - `verifiedReplyAt != null`（已通过独立后台 `readiness_challenge` 真实回复——仅检测接收器不放行！）
     - `credentialState === "active"`
   - 派发 1 条不含任何敏感信息的公开研究测试任务，确认 Muse 真实结果经由 Muse Bot 独立身份回传至 Discord 讨论串后，A08 方可标记通过。

### 撤权与远端停机分账步骤（绝不可混为一谈）
1. **Paperclip 端立即撤权**：调用 `POST /api/companies/:companyId/agents/:agentId/muse-binding/revoke`（吊销 OAuth Token、封锁派发、取消在途运行）。此时 Paperclip 强制标记 **`externalStopConfirmed: false`**——撤权本身不证明远端 worker 已停机。
2. **独立登记远端停机证明**：在个人 Muse 远端环境人工确认后台 worker 已完全停止后，调用 `POST /api/companies/:companyId/agents/:agentId/muse-binding/attest-stop`（携带精确 `MuseStopBoundary` 与 `expectedRevision`）。
3. **独立登记检测器清理证明**：在远端确认移除 `detector.sh` / 触发钩子并获取撤权后观测校验和（SHA-256），调用 `POST /api/companies/:companyId/agents/:agentId/muse-binding/attest-detector-cleanup`。
4. **关闭本地开关**：将 `.local/paperclip-team.json` 中 `muse.enabled` 与 `bots.muse.enabled` 恢复为 `false`，确认讨论串中提及 Muse 时仅提示未启用并透明跳过，绝不由 Codex/Antigravity 冒充。

---

## 7. 故障排查速查表

| 现象 | 常见原因 | 排查与处理 |
| --- | --- | --- |
| `pnpm self-check` 失败 | 缺少环境变量、非回环 `baseUrl`、雪花 ID 格式非法、重复 `applicationId`/`botUserId`/`tokenEnv`/`paperclipAgentId`、或开发/审查默认 Agent 相同 | 按输出缺失键名与结构报错修正 `.local/.env` 与 `.local/paperclip-team.json`（输出绝不回显密钥值）。 |
| `pnpm verify-bindings` 或 `pnpm start` 硬拒绝退出 | 配置身份冲突（重复 Token/ID）、`/users/@me` 或 `/oauth2/applications/@me` 与配置不匹配、非 Bot 账号 Token，或 Paperclip 管理 Bot 自身验身失败 | 逐一核对 4 个 Discord App 的独立 Token 与 ID；管理 Bot 必须健康方允许启动。 |
| 单个 Agent Bot 降级为 `disconnected` 或 `attention`，其余 Bot 正常 | 该 Agent Bot 启动/运行期遭遇 5xx/429/网络超时（`disconnected`）或 401/403/`4004` 令牌失效（`attention`） | 查看 Paperclip Bot 脱敏告警；`disconnected` 会由 `BotSupervisor` 自动指数退避重连；`attention` 需在 Discord Developer Portal 轮换该 Bot Token 并更新 `.local/.env` 后重启恢复；待发评论保留在其专属队列中，恢复后由原作者补发，绝不冒名代发。 |
| Paperclip 管理 Bot 恢复一直未变 `online`，或报 `gateway_ready_timeout` / 进入 `attention`（`reconnectSuppressed: true`） | 命中 R3-09 Gateway `READY`/`RESUMED` 门禁：REST 验身通过后，新 Gateway 会话在 `gatewayReadyTimeoutMs`（默认 `15_000` ms）内未收到 `READY`/`RESUMED`，或收到延迟致命关闭码（`4004`/`4010`–`4014`） | 通过 `getManagementHealth()` 与 `audit_log`（`management_bot_auth_failed` / `management_bot_degraded`）核对是否致命关断：若是超时/非致命断开，`BotSupervisor` 会自动有界退避重试；若是 `4004`/`4014` 致命鉴权/Intent 故障，已在 Developer Portal 修复 Token 或补齐 Intents 后调用 `recoverManagementBot({ token })` 或重启服务，且在真实 `READY`/`RESUMED` 前不会误报恢复或提前回补。 |
| 频道中收到固定错误提示「未能完成请求（关联编号：`err-<8hex>`）」 | 命中 R3-10 公开错误隔离边界：后端超时或异常详情仅写本地脱敏审计表，绝不公开透传至 Discord 频道 | 用第 3 节步骤 4 的 `sqlite3` 命令按 `err-<8hex>` 查询 `.local/paperclip-discord-team.sqlite` 中的 `audit_log` 定位脱敏根因；严禁将内部诊断文本回贴至公开 Discord 频道。 |
| `/task` 执行超时但已看到讨论串或 `backlog` 任务，暂未进入 `todo` | 命中 R3-11 分阶段建单保护：首次 `getIssue` 策略回读失败或策略核验未过，严禁在核验前提升为 `todo` | 无需手动新建第二个任务或讨论串；等待下一轮健康 `runPollTick()` 或服务重启执行 `recoverPendingTaskCreations()`，会自动复用已有讨论串与 `backlog` 任务完成策略复验、绑定与推进；若仍留在 `backlog`，检查 Paperclip 任务的 `executionPolicy` 与人类责任人是否满足要求。 |
| 点击旧审批卡被拒（提示 `sha_mismatch`、`handoff_retracted`、`review_approval_retracted` 或 `live_evidence_unavailable`） | 命中 R3-01/R3-02/R3-03 门禁：点击前实时拉取根评论发现新交接、原交接/审查批准已被删（`deletedAt`）、审查仅发表未审闲聊、或 Paperclip 评论读取瞬时失败/截断 | `live_evidence_unavailable` 为闭合保护，待 Paperclip 评论接口恢复后重试；若是换版或撤回，须由开发者发布新正式交接并由指定审查者发表正式批准结论后，等待下一次轮询自动签发新审批卡（绝不手动强行放行旧卡）。 |
| 慢后端交互提示交互令牌过期（`PATCH @original` 401）或错误提示 | Paperclip 后端响应超过 Discord 15 分钟交互令牌有效期或抛出异常 | 先按 `err-<8hex>` 查看 `audit_log`（`interaction_backend_error`）与 Paperclip 管理面核实后台状态；所有 `/interactions/` 与 `/webhooks/` 令牌均已脱敏为 `[REDACTED]`，且过期交互回调/编辑 `401` 不会误置 Paperclip Bot 为 `authFailed`。 |
| `/resume` 提示「挂起已解除，但存在 `wakeFailures` / `runningConfirmed: false`」 | Paperclip 成功解除了根或祖先挂起，但部分子树任务的 Agent 唤醒失败或尚未进入运行态 | 按回复中列出的 `wakeFailures` 任务号检查对应 Agent 状态、额度或执行锁，必要时在 Paperclip 单独重新唤醒，切勿假定 Agent 已自动恢复运行。 |
| 讨论串出现 `delivery_unknown` 告警 | 发送 Discord 消息时发生网络超时/连接重置（SDK 配置 `retries: 0` 防盲重发），无法确认对端是否落库 | 查看 Paperclip Bot 告警中给出的 `[pdt:<12-hex>]` 来源标签，在目标 Thread 近期消息中核对：已出现则标记已送达，未出现再触发单条重试，切勿盲目并发重发。 |
| 审查打回报 `409 native_run_status_reported_by_finish` | 命中上游 `#22494`（审查者使用了 `paperclip_runner`） | 按第 3 节步骤 2 将审查者切为 `adapterType: "codex_local"` + `runner: "legacy"`。 |
| 人类审批阶段在 Web UI 无法点击或报 `422` | 命中上游 `#25976` | 按第 3 节步骤 5.B 使用人类本人已认证凭据执行 `PATCH /api/issues/:id`（附精确 `expectedExecutionStageId` 与 `expectedExecutionStageAttemptId`）。 |
| 自由文本追问无响应但 `/note` 正常 | Paperclip Bot 未在 Discord 开发者后台开启 `Message Content Intent` | 开启 Paperclip Bot 的 `Message Content Intent` 并将 `hasMessageContentIntent` 设为 `true`，或保持 `false` 并统一使用 `/note` 补充要求。 |

---

## 8. 真实环境联调验收清单（当前均标为 `UNTESTED LIVE`）

离线回放与契约测试只能证明有限场景下状态机与线协议的正确性，**不能替代真机与真实平台验收**。上线或正式移交前，必须在隔离测试频道与隔离仓库中逐项执行并记录版本、时间与脱敏回执编号：

| 验收分组 | 检查项 | 对应编号 | 当前状态 |
| --- | --- | --- | --- |
| **真实 4-Bot 权限与网关** | 4 个独立 Discord App 按第 2 节最小权限入群；`verify-bindings` 通过；核对实际 `message.author.id` 与四应用一一对应；伪造名与 Webhook 均被拦截 | A10, A11 | **UNTESTED LIVE** |
| **同串协同与并发乱序** | 两任务交错发言 + 子任务回报不串线；四客户端同时收到双提及与串内单 `@Codex`，只建 1 任务、无重复唤醒、无引用/角色提及误触发 | A01, A02, A03, A09 | **UNTESTED LIVE** |
| **权限隔离与安全脱敏** | 访客账号发指令/伪造审批/跨频道查询全部被拒；模拟密钥遮盖标注 `[脱敏]`；正文中 `@everyone`/`<@&role>` 不触发任何群体通知 | A04 | **UNTESTED LIVE** |
| **手机端 Discord 实操** | 在真实 iOS/Android Discord 手机端完成 `/task`、直接 `@` 成员、自由文本追问（或 `/note`）、查看分段交接与审查意见、查看审批卡片 | 体验验收 | **UNTESTED LIVE** |
| **真实 Runner 返工与审批** | 真实 Paperclip `v2026.1221.0` + Antigravity（真实授权与额度）+ Codex（`codex_local` legacy）跑通 3 轮打回自动转人工，以及人类通过 `#25976` 缓解链路完成一次有效验收与过期/重放/改 SHA 拦截 | A06, A07 | **UNTESTED LIVE** |
| **单 Bot 断线与网络恢复** | 真实 429 限流遵循 `Retry-After`；手动断开单个 Agent Bot，确认其余 Bot 正常工作、Paperclip Bot 告警、重连后原 Bot 补发；断网期间发消息重连后多页 REST 回补 | A05, A11 | **UNTESTED LIVE** |
| **macOS 生命周期实测** | 分别实测并记录：① 锁屏恢复 ② 休眠唤醒恢复 ③ Wi-Fi 断网重连 ④ 登录后 LaunchAgent 自动拉起恢复 ⑤ 冷重启（须注明「未登录不启动，人类登录后恢复」；未经授权严禁自动重启主机） | 运维验收 | **UNTESTED LIVE** |
| **可选 Meta Muse 实测** | 独立批准公网裸 HTTPS 后，实测配对、`receiverContactAt`、`verifiedReplyAt`、脱敏研究任务回传、撤权（确认 `externalStopConfirmed: false`）及独立 `attest-stop`/`attest-detector-cleanup` | A08 | **UNTESTED LIVE** |

## 私有频道实测与独立讨论任务

在固定版 v2026.1221.0 上，已分配的 backlog 任务转入 todo 时由服务端自动调度。首次查询运行记录可能为空，客户端应等待记录出现，避免重复唤醒。任务运行列表的主键字段为 runId。

多人讨论可在项目内显式设置 `"separateDiscussionTasks": true`。主任务不指定执行者，每轮每人领取独立子任务。后续轮次带入同串最近的可共享回复。子任务完成后才启动下一轮。主任务的 todo 表示仍可接收追问，讨论轮次由桥接层单独显示。未配置此选项时保留原有的按需委派行为。

私有测试中验证了双提及、每位参与者两轮独立回复、自动停止、原串人工追问、网关重启及状态查询。Antigravity 实测使用 Google CLI 的只读讨论模式，未验收原生 ACP 写代码、真实审查审批与全机重启。

个人版 Muse 的 Discord 应用身份与外部执行权限分开核验。仅凭 Discord 身份验证不能启用研究任务。实测 Muse 连接卡在授权页提示缺少必要参数，未取得后台验证回信。保持默认禁用，普通讨论不得自动邀请 Muse。启用前须完成受限项目、认证 HTTPS、真实配对与独立后台应答，并按已批准的研究范围限制派单。
