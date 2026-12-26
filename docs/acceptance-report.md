# 第五轮候选验证记录

2026-12-26。基线 d133e69 加入上一轮六个独立文件后，离线复现 102/111，9 例失败。接手时未提交实现已达 110/111，旧格式识别函数缺失导致类型检查和一项历史用例失败。最终 29 个文件 143/143 通过，其中历史 111 项与本轮新增 32 项。13 份独立测试逐字节一致，共 34 项。项目模拟结果与上游路由测试分开统计。以下为实现者自测，独立审查结论留在[交接单](codex-review-handoff.md)。

| 问题 | 改动与回归证据 |
|---|---|
| R4-01 | 正式 HTTP 审查活动与版本、运行、审查人、阶段和尝试关联。r5-review 覆盖 10 项，包括发卡后证据消失。无活动接口的历史内存替身只能证明模拟阶段迁移。 |
| R4-02 | 串内命令统一查实时范围，解除继承挂起时另查祖先。r4-inbound 三条迁移用例和 r5-workflow 的跨项目祖先用例通过。 |
| R4-03 | 在同步和实际发送前核对归属，子任务与根任务逐层核实。r5-outbound 新增五项，含查询暂时失败和编辑回退。 |
| R4-04 | 保存原始身份，重复投递不能覆盖恢复记录。配置漂移、身份缺失转人工。读回审批人改变时不提升任务。r5-workflow 合计七项。 |
| R4-05 | 区分会话代次，恢复握手不被旧轮询中断。r5-gateway 三项覆盖迟到事件、并发恢复和握手后立即掉线。 |
| R4-06 | 创建前保留委派意图，结果不明时核对，避免重复唤醒。r5-child 五项。r5-contract 两项覆盖旧数据库迁移重开及嵌套 409 游标。 |

固定标签路由复现 3/3。Headless 两项使用嵌入式 PostgreSQL，子任务路由一项使用上游模拟服务。详见兼容性台账第 3.2 节。未验证真实账号权限、外部对象同步、实际 Agent 启动、付费额度、真实限流、重启或生产网络。此前已创建的 Discord 应用不等于完成运行时验收。

## 历史记录

以下保留第四轮数据和当时的行号，运行现状以本页顶部与第五轮交接为准。

# 验收与独立审计报告（A01–A11 · Round 4 修订版）

> **重要范围声明（严格沿用 Codex Round 1 / Round 2 / Round 3 独立审查口径）**：  
> **本仓库的全部 Vitest 自动化测试均运行在离线受控仿真与线协议契约夹具之上，仅证明有限场景下的状态机、持久化与 HTTP/Gateway 契约行为，绝对不能据此宣称系统已生产就绪，也绝对不能据此认定 A01–A11 在真实 Discord、真实 Paperclip、真实 Runner/Muse 或真实 macOS 生命周期下已端到端通过！**  
> 所有真实外部平台与真机项均显式标为 **`真实平台未测（UNTESTED LIVE）`**，在真机实测与真实线协议联调补齐前不得推定线上可用。

> **核验日期**：`2026-12-25`  
> **目标仓库分支**：`feat/upstream-first-multi-bot-team`  
> **审查演进基线**：`main`（`fff96f40447ef6e7f3df0734021690a0bd934061`，未改动）→ Round 1（`8d350e529be2e0e6e61ae4a5b17176eac7e1238b`）→ Round 2（`4f4ab828a5943ec28339c8159f1af18125adcaa6`）→ Round 3（`ca012485caf5f753839a35e51790f55d71158931`）→ 当前为 **Round 4 独立审查候选**  
> **上游锁定基线**：`paperclipai/paperclip` **`v2026.1221.0`**（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）  
> **同步比对参考**：`paperclipai/paperclip` `origin/master`（`78fe27f733e1589e2f87f66d3dc31685e55507d4`，`2026-12-25`）、`paperclipai/paperclip-docs` `origin/main`（`e93c1c5934f76049597f7feffbb6ce1d38879344`，`2026-12-24`）

---

## 1. Round 3 修复前 vs Round 4 修复后对比证据

### 1.1 Round 3 独立 Codex 审查复现失败基线（`ca01248` + 5 份未改动 Codex R3 独立测试套件）

将 Codex Round 3 独立审查交付的 5 份测试文件（`tests/codex-r3-approval.test.ts`、`tests/codex-r3-gateway.test.ts`、`tests/discuss3.test.ts`、`tests/r3-command.test.ts`、`tests/r3-inbound.test.ts`）原样放入 Round 3 提交 `ca01248` 后，单跑新增 5 文件实测 **`1/12` 通过（`11` 失败）**（仅正常审批对照 `R3 approval: control` 通过），全量合跑实测 **`16` 文件、`66/77` 通过（`11` 失败）**：

| 编号 | Codex Round 3 独立测试文件与用例 | 修复前（`ca01248`）原样实测失败摘要 | 对应根因 | 修复后（Round 4 候选）结果 |
| --- | --- | --- | --- | --- |
| **R3-01** | `tests/codex-r3-approval.test.ts` · `R3 approval: swap-before-click` | `res.ok: true !== false`、`humanDecisions.length: 1 !== 0`、`issue.status === "done": true !== false`（A 发卡后开发者提交 B，不等轮询直接点 A 仍批准进入 `done`） | `src/approval-workflow.ts` 点击审批前虽重读 `issue`，但未实时重拉根评论校验最新有效正式根交接，仍用本地旧 SHA 提交人类决定 | **通过**（`res.ok === false`, `humanDecisions === 0`, 非 `done`；另补 `r3-regressions` 并发点击与实时评论失败 `live_evidence_unavailable` 回归） |
| **R3-02** | `tests/codex-r3-approval.test.ts` · `R3 approval: retract-after-review` | `res.ok: true !== false`、`humanDecisions.length: 1 !== 0`、`issue.status === "done": true !== false`（删除原交接并重扫后旧卡仍通过） | `src/outbound-sync.ts` 同 attempt 早退前未核验 `handoffCommentId` 是否已被 `deletedAt` 撤回，点击前也未复查并清除 `reviewedHeadSha`/作废挑战 | **通过**（同步与点击双路径检测交接/批准撤回并原子 `clearReviewedHandoffState`；另补 `r3-regressions` 无前置同步直接点击撤回与审查批准撤回回归） |
| **R3-03** | `tests/codex-r3-approval.test.ts` · `a casual reviewer note in the same polling batch cannot approve a new version` | `reviewedHeadSha: 'bbbb222' !== null`、`openApprovalChallenges.length: 2 !== 0`（审查人明确说未审 B 仍被当成批准 B） | `src/outbound-sync.ts` 仅凭审查人作者和评论顺序推断批准，未校验 `executionState.{lastDecisionOutcome,completedStageIds}` 与正式正向批准证据（未排除否定/未审闲聊） | **通过**（`reviewedHeadSha === null`, `0` 开放挑战；另补 `r3-regressions` `changes_requested`/缺 `completedStageIds`/中英否定与错 SHA 回归） |
| **R3-04** | `tests/r3-inbound.test.ts` · `REST backfill must not write into a moved project when the recovery scope check is temporarily unavailable` | `rows.filter(c => c.body.includes("r3-scope")).length: 1 !== 0`（任务移出授权项目且恢复 `getIssue` 短暂失败时，同轮 REST 重放仍写入新项目 1 次） | `src/inbound-router.ts` 三入口缺少统一的实时项目范围守卫，且 `getIssue` 短暂异常后发生旁路回落写入 | **通过**（`0` 写入；三入口统一 `verifyLiveIssueScope`，瞬时故障保持 `"failed"` 并阻断 REST 游标；另补 `r3-regressions` 跨项目/跨公司 + 恢复自愈回归） |
| **R3-05** | `tests/r3-inbound.test.ts` · `a later live gateway reply must not skip an earlier Discord-only instruction during REST recovery` | `rows.filter(c => c.body.includes("r3-missed")).length: 0 !== 1`（后到的 Gateway 实时消息 B 推进共享水位，导致更早仅存在于 Discord 的 A 永久遗漏） | `src/store.ts` 与 `src/inbound-router.ts` 将实时 Gateway 水位与 REST 已扫描游标混为一列，导致补拉越过未扫描区段 | **通过**（`r3-later` 1 条且 `r3-missed` 1 条；分离 `last_rest_scanned_discord_message_id` 与 `last_inbound_discord_message_id`；另补 `r3-regressions` 真实文件 SQLite 关闭重开与中段故障不跳游标回归） |
| **R3-06** | `tests/r3-inbound.test.ts` · `one transient delegated-child lookup error must not create a duplicate child task` | `children.map(c => c.id)` 含 2 个子任务（`[a100...002, a100...003]`）而非 `[a100...002]`（已委派子任务查询瞬时失败触发重复新建子任务） | `src/coordinator-context.ts` 与 `src/inbound-router.ts` 未区分「查询瞬时不可用」与「确认 404/失效」，瞬时错误即停用原映射并新建子任务 | **通过**（仅保留 1 个原始子任务；四态 `resolveVerifiedDelegatedChildTask` + `DelegatedChildLookupUnavailableError`；另补 `r3-regressions` 瞬时失败保留映射恢复唤醒 vs 确认 `404` 重建回归） |
| **R3-07** | `tests/discuss3.test.ts` · `unshared note must not consume failed second-round dispatch` | `wakeupCalls.map(w => w.agentId): [] !== ['00000000-0000-4000-8000-000000000103']`（第二轮唤醒失败后出现未共享普通草稿，重试被吞且无人进入回复集合） | `src/approval-workflow.ts` `reconcilePriorDiscussDispatchAttempt` 未复用 `isCommentShareable`，将普通未共享草稿误判为本轮已回复 | **通过**（未共享草稿、`internal: true` 与已删 `[share]` 均不吞重试；另补 `r3-regressions` 三类非法草稿回归） |
| **R3-08** | `tests/discuss3.test.ts` · `second-page delivered round-two response must suppress retry` | `wakeupCalls.map(w => w.agentId): ['00000000-0000-4000-8000-000000000103'] !== []`（有效回复排在第 51 条即第 2 页，仅查前 50 条导致重复唤醒一次） | `src/approval-workflow.ts:3116` 硬编码单页 `limit: 50` 读取评论，未全分页核对且未对读取不确定态保留待核对 | **通过**（`[]` 零重复唤醒；统一复用 `listAllCommentsAscending`，读失败/截断返回 `uncertain_keep_pending`；另补 `r3-regressions` 第 125 条第 3 页回复与读失败不盲唤回归） |
| **R3-09** | `tests/codex-r3-gateway.test.ts` · `a REST-valid bot that never reached Gateway READY must not emit a recovery or backfill before delayed 4014` | `{ onlineBeforeReady: true, reported: true, callbacks: 1, logged: true }` vs 期望 `{ false, false, 0, false }`（REST 验身通过但新连接未 `READY` 且随后 `4014`，却提前置 `online`、报成功、记日志并回补一次） | `src/discord-client.ts` 与 `src/cli.ts` 仅凭 REST `verifyBotIdentity` 与发起 `start()` 即认定恢复完成，缺少当前会话 `READY`/`RESUMED` 门禁与超时清理 | **通过**（`{ onlineBeforeReady: false, reported: false, callbacks: 0, logged: false }`；另补 `r3-regressions` `RESUMED` 单次恢复、`gatewayReadyTimeoutMs` 超时、致命 `4004`、过期交互 `401` 防误隔离与 `runPollTick()` 自愈回归） |
| **R3-10** | `tests/r3-command.test.ts` · `status must not publish raw backend diagnostics to the whole thread` | 公开回复含原样注入诊断串 `PRIVATE_DIAGNOSTIC_SAMPLE` | `src/paperclip-client.ts` 将后端原始诊断塞入 `err.message`，`src/approval-workflow.ts` 直接将 `err.message` 拼入非临时公开回复 | **通过**（公开回复仅含固定安全文案 + `err-<8hex>` 关联编号，脱敏诊断仅写 `audit_log`；另补 `r3-regressions` 全命令与审批错误边界 + Muse `204`/`{ binding: null }` 回归） |
| **R3-11** | `tests/r3-command.test.ts` · `failed task readback must leave a recoverable binding, not two untracked resources` | `getThreadBindingByThreadId(...)?.rootIssueId: undefined !== '00000000-0000-4000-8000-000000000001'`（已创建 1 串 + 1 个 `backlog` 任务，首次读回超时后事件被标 `completed`，重启恢复后绑定仍为空） | `src/approval-workflow.ts` `/task` 未按步持久化资源 ID 且将异常吞为回复后标记完成，启动恢复无记录可续跑 | **通过**（复用已有讨论串与 `backlog` 任务恢复绑定且未核验前绝不提升；另补 `r3-regressions` 真实文件 SQLite 关闭重开零孤儿恢复、策略不合格保持 `backlog` 与撤权标 `ignored` 回归） |

> **历史演进全链路对照（完整留痕）**：  
> - **Round 1（`8d350e5`）**：原有 6 套件 `24/24` + Codex R1 独立套件 `0/5` = `24/29`  
> - **Round 2（`4f4ab82`）**：既有 `46/46` + Codex R2 独立套件 `0/5` = `46/51`  
> - **Round 3（`ca01248`）**：既有 11 套件 `65/65` + Codex R3 独立 5 套件 `1/12` = `16` 文件 `66/77`（`11` 失败）  
> - **Round 4 候选（当前工作树）**：**`17/17` 文件、`99/99` 通过**（`0` 跳过、`0` 失败、`0` `unhandledRejection`、`0` `$TMPDIR/pdt-*` 残留）

### 1.2 Round 4 候选全量离线验证命令与实测结果

在 Node `v24.24.0` 与 `pnpm v10.34.10` 环境下新鲜实测（**全部 7 份 Codex 独立测试文件与交付原件 `cmp -s` 逐字节一致**；**原有 6 个测试文件 24 条用例 `git diff ca01248` 为 0 字节**）：

| 检查项 | 精确命令 | 实测结果 | 证据摘要 |
| --- | --- | --- | --- |
| **离线冻结依赖安装** | `pnpm install --offline --frozen-lockfile` | **exit 0（189ms）** | 保持锁定 3 个官方模块化 Discord SDK 包（`@discordjs/rest@2.6.3`、`@discordjs/ws@2.0.4`、`discord-api-types@0.38.55`），**0 新增运行时依赖** |
| **TypeScript 全量类型检查** | `pnpm typecheck`（`tsc --noEmit`） | **exit 0（0 错误）** | 覆盖全部 14 个 `src/**/*.ts`、20 个 `tests/**/*.ts`（3 夹具 + 17 测试套件）与 `vitest.config.ts` |
| **生产构建与产物布局校验** | `rm -rf dist && pnpm build` + 校验 `dist/cli.js`、无 `dist/tests/`、`node dist/cli.js self-check` 后清理 `dist/` | **exit 0（`BUILD_LAYOUT_OK`）** | 产出 `dist/cli.js`，无 `dist/tests/`；虚构唯一 env 下 `node dist/cli.js self-check` 返回 `ok: true`；验证后已删除 `dist/` |
| **Codex Round 3 五份独立套件（原样未改）** | `pnpm exec vitest run tests/codex-r3-approval.test.ts tests/codex-r3-gateway.test.ts tests/r3-command.test.ts tests/r3-inbound.test.ts tests/discuss3.test.ts` | **5/5 文件，12/12 通过（0 跳过，386ms）** | 修复前 `1/12`（`11` 失败）→ 修复后 **`12/12` 全通过**；5 文件 `cmp -s` 均逐字节一致 |
| **全部 7 份 Codex 独立套件字节完整性** | `shasum -a 256` + `cmp -s` 校验全部 7 文件 | **7/7 逐字节一致（22/22 通过）** | 精确 SHA-256 见下方 §1.3 |
| **原有 6 个测试文件零修改校验** | `git diff ca01248 -- tests/a01-a04* tests/a05* tests/a06-a07* tests/a08* tests/a09-a11* tests/config-http-and-contrast*` | **0 字节差异（24/24 通过）** | 相对 `4f4ab82` 与 `ca01248` 均 0 字节变更 |
| **全量离线验收与回归套件** | `pnpm test`（`vitest run`） | **17/17 文件，99/99 通过（0 跳过，0 失败，1.02s）** | 原有 6 套件 `24/24` + Codex 独立 7 套件 `22/22` + P1/R2/R3 回归 4 套件 `53/53` |
| **配置自检（空环境变量）** | `env -i PATH="$PATH" HOME="$HOME" pnpm self-check -- --config configs/paperclip-team.example.json` | **exit 1（符合预期）** | 仅列出 4 个缺失环境变量名（`PAPERCLIP_BOARD_TOKEN`、`DISCORD_BOT_TOKEN_PAPERCLIP`、`DISCORD_BOT_TOKEN_CODEX`、`DISCORD_BOT_TOKEN_ANTIGRAVITY`）及可选人类 Token 降级提示 |
| **配置自检（虚构唯一密钥 + 零泄露）** | 注入唯一虚构密钥运行 `pnpm self-check` 并 `grep` 断言零回显 | **exit 0（`ok: true`，`ZERO_SECRET_LEAKS`）** | `enabledBots: ["paperclip", "codex", "antigravity"]`，`museEnabled: false`，stdout/stderr 零密钥片段 |
| **上游基线脚本语法校验** | `bash -n scripts/verify-upstream-baseline.sh` | **exit 0（`BASH_OK`）** | 语法无误 |
| **macOS LaunchAgent 模板校验** | `plutil -lint configs/launchd/com.example.paperclip-discord-team.plist.example` | **exit 0（`OK`）** | 合法 XML plist，仅含 `/path/to/...` 占位符，不含密钥 |
| **14 文件台账与卫生检查** | `wc -l src/*.ts` + 覆盖扫描 + `$TMPDIR/pdt-*` 检查 + 私有路径/密钥扫描 | **14/14 覆盖（`17,872` LOC），0 残留，0 泄露** | `TMP_LEAKS=0`，无真实 Token/私钥，无本机私有路径，`main`（`fff96f4`）完全未改动 |

### 1.3 全部 7 份 Codex 独立测试文件 SHA-256（`cmp -s` 逐字节一致）

| 测试文件 | 用例数 | 实测结果 | 精确 SHA-256 |
| --- | ---: | --- | --- |
| `tests/independent.test.ts`（Codex R1） | 5 | **5/5 通过** | `be6991dc2471f2982d8beed2a62df7d9a18e295faeb1210694fa64abb4ca4338` |
| `tests/codex-r2.test.ts`（Codex R2） | 5 | **5/5 通过** | `55f6e41ef555c8fc57af760df7133665884c919f60ab0ef9c141f38398b2e59b` |
| `tests/codex-r3-approval.test.ts`（Codex R3） | 4 | **4/4 通过** | `874f97d49b114d0f57c140456b06a5250c411c53a6ef824212079136c57c31b3` |
| `tests/codex-r3-gateway.test.ts`（Codex R3） | 1 | **1/1 通过** | `5b4d93a223bf47bd5f375fcdc49fda9d2cb69d3696678f4e6041efd56759a93a` |
| `tests/discuss3.test.ts`（Codex R3） | 2 | **2/2 通过** | `ced18a275b66eb3ccc56888ecf0a4e57e76c7597be9a1983642044d45edb57f4` |
| `tests/r3-command.test.ts`（Codex R3） | 2 | **2/2 通过** | `901f4ca95db725c461ce4a7c41f466c8cbc269117ed64c24d41f32a4d4b06c48` |
| `tests/r3-inbound.test.ts`（Codex R3） | 3 | **3/3 通过** | `edd5c89025b7ca9d0f4c3685c9c1647a5a33845691a5bfb0832af0c43eba1328` |

### 1.4 Round 4 全量测试文件明细（17 文件 / 99 用例，离线有限场景）

| 测试文件 | 用例数 | 实测结果 | 覆盖范围 |
| --- | ---: | --- | --- |
| `tests/a01-a04-sync-security.test.ts` | 4 | **4/4 通过**（原有未改） | A01 串线/子任务/分片、A02 乱序/重扫/撤回残余风险、A03 追问/游标重试/防循环、A04 访客/脱敏/禁提及 |
| `tests/a05-recovery-restart.test.ts` | 4 | **4/4 通过**（原有未改） | A05 429 退避 FIFO、`delivery_unknown` `[pdt:<tag>]` 核查、真实临时 SQLite 崩溃重启回补、暂停 409 不误推进水位 |
| `tests/a06-a07-policy-approval.test.ts` | 5 | **5/5 通过**（原有未改） | A06 `backlog` 回读与 3 轮返工转人工、`discuss` 两轮、`review`、`/pause`/`/resume`/`/note`/`/status`、A07 审批核验与 `#25976` 降级 |
| `tests/a08-muse-gate.test.ts` | 4 | **4/4 通过**（原有未改） | A08 Muse 默认关闭三 Bot 独立跑通、就绪门禁、简报拦截源码/密钥、撤权与停机/清理分账 |
| `tests/a09-a11-multibot.test.ts` | 3 | **3/3 通过**（原有未改） | A09 空正文不抢占与精准 `@Codex`、A10 四 Bot `author.id` 核身与防伪造、A11 单 Bot 断线隔离与错绑拦截 |
| `tests/config-http-and-contrast.test.ts` | 4 | **4/4 通过**（原有未改） | 配置自检、Paperclip/Discord HTTP 线协议（`allowed_mentions`、`stale_reply_cursor`、交互路径脱敏）、Native-vs-P4 对照 |
| `tests/independent.test.ts` | 5 | **5/5 通过**（Codex R1 原样未改） | P1-01 并发建单建串、P1-02 201 评论离线积压、P1-03 轮询自动审批卡、P1-04 `payload.issueId` 与 202 `skipped`、P1-05 `activePauseHold` 与 `wakeFailures` |
| `tests/codex-r2.test.ts` | 5 | **5/5 通过**（Codex R2 原样未改） | R2-1 子任务提交不覆盖已审根提交、R2-2 较新成功消息不遮盖更早失败指令、R2-3 `@` 提及不唤醒同人无关普通子任务、R2-4 慢后端下 `/pause` 3 秒内先行确认、R2-5 第二轮讨论分派失败重启/重扫恢复双收件人 |
| `tests/codex-r3-approval.test.ts` | 4 | **4/4 通过**（Codex R3 原样未改） | 正常审批对照 + R3-01 换版后点击旧卡拦截 + R3-02 撤回交接后拦截 + R3-03 同批未审闲聊不得批准新版本 |
| `tests/codex-r3-gateway.test.ts` | 1 | **1/1 通过**（Codex R3 原样未改） | R3-09 REST 验身有效但未达 Gateway `READY` 且随后延迟 `4014` 时绝不置 `online`、不报恢复、不写日志、不触发回补 |
| `tests/discuss3.test.ts` | 2 | **2/2 通过**（Codex R3 原样未改） | R3-07 未共享草稿不吞第二轮失败重试 + R3-08 第二页（第 51 条）有效共享回复抑制重复唤醒 |
| `tests/r3-command.test.ts` | 2 | **2/2 通过**（Codex R3 原样未改） | R3-10 `/status` 公开回复绝不透传后端原始诊断标记 + R3-11 `/task` 读回失败保留可恢复绑定而非双孤儿资源 |
| `tests/r3-inbound.test.ts` | 3 | **3/3 通过**（Codex R3 原样未改） | R3-05 后到实时 Gateway 回复不跳过更早仅在 Discord 的指令 + R3-04 恢复范围查询短暂不可用时 REST 回补不误写迁移项目 + R3-06 委派子任务查询瞬时失败不建重复子任务 |
| `tests/p1-regressions.test.ts` | 12 | **12/12 通过**（仅 P1-02 入站回补单处对齐 R3-05 分离 REST 游标） | P1-01 并发竞态与崩溃续跑（3）；P1-02 550 出站/断页重启/删锚恢复/235 入站多页回补（首次从 `"0"` 扫描并去重，续扫从已提交 `lastRestScannedDiscordMessageId` 续拉）（4）；P1-03 审批与换版重审门禁（2）；P1-04 5 态唤醒与子任务委派（2）；P1-05 外部与祖先暂停/`wakeFailures`（1） |
| `tests/p1-06-fault-isolation.test.ts` | 7 | **7/7 通过**（5 P1-06 + 2 R2-06，0 `unhandledRejection`） | P1-06 回调异常隔离、身份冲突/管理 Bot 启动硬拒绝、Agent Bot 降级隔离与恢复（5）；R2-06 Paperclip 管理 Bot 运行期瞬断退避 vs 致命 `4004`/`4014`/REST `401` 抑制重连与 `recoverManagementBot`（2） |
| `tests/r2-regressions.test.ts` | 12 | **12/12 通过**（Round 3 回归） | R2-01（3）、R2-02（2）、R2-03（1）、R2-04（3）、R2-05（3）全边界回归 |
| `tests/r3-regressions.test.ts` | 22 | **22/22 通过**（Round 4 新增，1,969 LOC） | **R3-01/02（4）**：点击 `listComments` 失败（`live_evidence_unavailable`）+ 实时换版（`sha_mismatch`）、并发 `Promise.allSettled` 点击最多 1 次决定、无前置同步直接点击已撤回交接、审查批准撤回（同步后与无前置同步点击均清空 `reviewedHeadSha`、作废开放挑战并记审计 `review_approval_retracted_invalidated`）+ 点击缺失 `completedStageIds` 作废与 `/task head_sha`（`handoffCommentId === null`）正常验收；**R3-03（2）**：`lastDecisionOutcome === "changes_requested"` 与缺失 `completedStageIds` 阻断绑定、中英否定/推迟/错 SHA 拒批 vs 有效中文/英文批准绑定；**R3-04（2）**：移出 `projectId` 与移出 `companyId` 在 live/recovery/backfill 及 `/note`（`phase: "slash_note"`）全入口阻断（0 写入）、瞬时 `getIssue` 在入站与 `/note` 均闭合（0 写入、锁游标、`/note` 返 `err-<8hex>` 零诊断泄漏），恢复后对授权任务精确写入 1 条；**R3-05（2）**：真实文件 SQLite 关闭重开恢复 `M1`/`M3` 并去重 `M2`/`M4`、后续从 `M4` 续扫，以及 `M3` 瞬时故障期间游标严格 `< M3` 恢复后再推进至 `M4`；**R3-06（2）**：瞬时 `getIssue` 保留委派映射（0 重复子任务）重试唤醒原 `childIssueId` vs 确认 `PaperclipApiError(404)` 停用旧映射并重建新子任务；**R3-07/08（3）**：未共享草稿/`internal:true`/已删 `[share]` 均不吞重试、第 125 条（第 3 页）有效回复抑制重唤并写 `discussRespondedInRound`、瞬时 `listComments` 保持 `uncertain_keep_pending` 零盲唤；**R3-09（3）**：`RESUMED` 单次恢复 + `gatewayReadyTimeoutMs` 超时退避 + 致命 `4004` 抑制重连、过期交互回调 `401` 不触发 `authFailed`、`BotSupervisor.runPollTick()` 仅在健康时触发建单与入站恢复；**R3-10（2）**：全命令（`/status`/`/pause`/`/resume`/`/note`/`/task`）与审批按钮零透传原始诊断且含 `err-<8hex>` + `audit_log` 存脱敏诊断、`PaperclipHttpClient` 兼容 `{ binding: null }` 与 `204 No Content`；**R3-11（2）**：`/task develop` 读回失败后真实文件 SQLite 关闭重开 `recoverOnStartup()` 复用 1 串 1 单（0 孤儿）绑定并幂等提升 `backlog -> todo`、策略不合格保持 `backlog` 与撤权标 `"ignored"` 不提升 |
| **合计** | **99** | **99/99 通过（0 跳过，0 失败）** | **仅证明离线有限场景与线协议契约，不等同于真实平台端到端通过** |

### 1.5 上游 Paperclip `v2026.1221.0` 官方 Discord 离线测试基线（历史已复现，Round 4 未重跑上游）
在隔离临时克隆中通过 [scripts/verify-upstream-baseline.sh](../scripts/verify-upstream-baseline.sh) 已验证的官方离线基线（本次 Round 4 仅改动本仓库适配层，未改动亦未重跑上游 283 项）：
- 官方 Discord 单元测试（`server/src/services/chat-discord*.test.ts`）：**8/8 套件，194/194 通过（0 跳过，`9.59s`）**
- 官方 Discord 集成测试（`embedded-postgres`，`server/src/__tests__/chat-channels/discord-*.integration.test.ts`）：**5/5 套件，89/89 通过（0 跳过，`71.70s`）**
- **合计**：**13/13 套件，283/283 通过（0 跳过，`81.29s`，离线仿真）**

---

## 2. Round 4 代码收敛与测试完整性摘要

严格遵循 Codex Round 3 要求（“保留原测试断言与所有正常对照，优先复用上游正式决策、分页和条件写入接口。禁止新增第二套 Gateway、任务库或审批系统”）：
1. **0 新增运行时依赖、0 新增 `src/` 文件、0 新增 SQLite 表**：维持 3 个锁定官方模块化 Discord SDK（`@discordjs/rest@2.6.3`、`@discordjs/ws@2.0.4`、`discord-api-types@0.38.55`）、14 个 `src/*.ts`（共 `17,872` LOC）与 10 张桥接表不变（仅幂等新增 `thread_bindings.last_rest_scanned_discord_message_id` 与 `inbound_events.interaction_payload_json` 2 列）。
2. **主动收敛跨模块重复实现并删除 5 处死代码**：公共分页、可分享判定、正式交接/批准解析、阶段检测、终态判定与实时项目范围守卫全部收敛至 `src/coordinator-context.ts`；删除 `extractHandoffShas`、`OutboundSync.recoverOnStartup`、`StateStore.enqueueOutboxAndAdvanceCursor`、`StateStore.markInboundEventCompleted`、`BotFaultEvent` 5 处 0 调用死代码；`src/outbound-sync.ts` 净减少 **`-48` LOC**（`1,338 -> 1,290`）。
3. **测试夹具与历史测试零篡改**：全部 3 个夹具（`tests/helpers/*`）、全部 6 个原有测试文件（`24` 用例）与全部 7 份 Codex 独立测试文件（`22` 用例）相对 `ca01248` / 原件均为 **0 字节修改**；仅同步更新 `tests/p1-regressions.test.ts` 单处 P1-02 入站回补断言以匹配 R3-05 分离 REST 游标（首次从 `"0"` 扫描并去重，续扫从 `lastRestScannedDiscordMessageId` 续拉），并新增 `tests/r3-regressions.test.ts`（`22` 项边界/并发/重启回归）。
4. **诚实记录真实运行时线协议差异**：在 [docs/compatibility.md](compatibility.md) §3.2 显式披露 5 项离线仿真与上游 `v2026.1221.0` 真实线协议差异（含 `POST /comments` `clientRequestId`/`kvLabels` vs Headless 通道、`createIssue` `metadata` 剥离，以及默认禁用的 Muse 3 处 `.strict()` 写载荷），供真机联调前核查。

---

## 3. A01–A11 验收矩阵（严格区分「离线有限场景通过」与「真实平台未测」）

> **状态口径**：  
> - **离线有限场景通过**：在本仓库无凭据离线 Vitest 仿真与线协议契约测试中通过，**不代表真实 Discord/Paperclip/Runner/macOS 端到端通过**。  
> - **真实平台未测（`UNTESTED LIVE`）**：尚未连接真实 Discord 4-Bot、真实 Paperclip 实例、真实移动端、真实 Runner/Muse 或在真机执行生命周期演练。

| 编号 | 验收场景 | 原生 Paperclip `v2026.1221.0` 覆盖状态 | 离线有限场景通过（测试证据） | 真实平台未测（`UNTESTED LIVE`） |
| --- | --- | --- | --- | --- |
| **A01** | 两任务交错发言 + 子任务回报不串线 | **未满足**：强制 `same_agent` 且同 `issueId`（[`#25170`](https://github.com/paperclipai/paperclip/issues/25170) / [`#13591`](https://github.com/paperclipai/paperclip/issues/13591)），跨 Agent 与子任务静默丢失 | **离线有限场景通过**：`a01-a04` (A01)、`config-http-and-contrast`、`p1-regressions` (P1-04)、`r2-regressions` (R2-01)、`r3-regressions` (R3-06)。覆盖两任务零串线、合法子任务汇入且绝不改写根候选 SHA、拦截跨公司/跨项目/超深度/环、拦截 `noSync`/`internal` 与 >2000 字无附件保序分片 | **UNTESTED LIVE**（需真实 4 Bot + 真实 Paperclip 实例） |
| **A02** | 乱序、重复回放与最终内容一致（含删锚与墓碑撤回） | **部分满足**：缺跨端点去重、无 `deletedAt` 撤回同步、CTE 缺失锚点返回 `[]` | **离线有限场景通过**：`a01-a04` (A02)、`independent` (201/201)、`p1-regressions` (550 出站、删锚 370 恢复)、`codex-r3-approval` (R3-02)、`r3-regressions` (R3-02)。覆盖乱序归一化、统一全分页原子游标、非推进尾扫、删锚恢复与交接/批准墓碑撤回即时失效 | **UNTESTED LIVE**（需真实 Discord 乱序/编辑/删除权限实测） |
| **A03** | 串内追问 + Bot/Webhook 引用不互答循环 | **基本满足（单 Bot）**：缺独立 `webhookId` 检查且 `@chat-adapter/discord` 漏 `ignoreRepliedUser` | **离线有限场景通过**：`a01-a04` (A03)、`codex-r2` (R2-2/R2-3)、`r3-inbound` (R3-04/R3-05/R3-06)、`r2-regressions` (R2-02/R2-03)、`r3-regressions` (R3-04/R3-05/R3-06)。覆盖仅记录 1 条人工补充、全入口项目范围拦截、分离游标防漏指令、拒绝 Bot/Webhook/系统/同僚回声 | **UNTESTED LIVE**（需真实 Webhook 与多 Bot 客户端，并核查 §3.2 `POST /comments` 线协议） |
| **A04** | 访客发指令、伪造审批、跨频道/跨项目拦截；脱敏、错误边界与禁群体通知 | **部分满足**：`@chat-adapter/discord` 漏设 `allowed_mentions: { parse: [] }`，默认 `allowUnlinkedPeople: true` | **离线有限场景通过**：`a01-a04` (A04)、`config-http-and-contrast`、`r3-inbound` (R3-04)、`r3-command` (R3-10)、`r2-regressions` (R2-02/R2-04)、`r3-regressions` (R3-04 跨项目/跨公司与瞬时故障闭合、R3-10 全命令与审批错误仅输出固定文案+`err-<8hex>` 且脱敏诊断入 `audit_log`) | **UNTESTED LIVE**（需真实访客 Discord 账号与频道角色权限实测） |
| **A05** | 断网新增评论、429 `Retry-After`、发送不明核对、进程重启双向补齐 | **部分满足**：缺入站 REST 历史回补、缺 `delivery_unknown` 自动比对告警、超 2000 字上传附件 | **离线有限场景通过**：`a05-recovery-restart` (4)、`independent` (201/201)、`codex-r2` (R2-2/R2-5)、`r3-inbound` (R3-05)、`r3-command` (R3-11)、`discuss3` (R3-07/R3-08)、`p1-regressions` (550 出站 + 断页重启 + 235 入站分离游标回补)、`r2-regressions`、`r3-regressions` (R3-05/R3-07/R3-08/R3-11 真实文件 SQLite 关闭重开零丢消息、零孤儿建单恢复与第 3 页讨论对账) | **UNTESTED LIVE**（需真实 Discord 429 桶、真实断网、锁屏、休眠、重启实测） |
| **A06** | 审查两轮打回，第三次转人工；暂停/恢复、分段建单与多参与者分派 | **核心原生满足（受 [`#22494`](https://github.com/paperclipai/paperclip/issues/22494) 影响）**：Native Runner 审查者打回遇 `409`；第 3 次升级保持 `status: "pending"` / `currentStageType: "review"` 且需非空人类责任人 | **离线有限场景通过**：`a06-a07` (A06)、`independent` (P1-04/P1-05)、`codex-r2` (R2-4/R2-5)、`discuss3` (R3-07/R3-08)、`r3-command` (R3-11)、`p1-regressions` (P1-04/P1-05)、`r2-regressions`、`r3-regressions` (R3-06/R3-07/R3-08/R3-11)。覆盖 `/task` 分步落盘与未核验禁提升、3 轮升级护栏、全分页可分享两轮讨论控流、无覆写唤醒与诚实暂停/恢复报告 | **UNTESTED LIVE**（需真实 Paperclip + Antigravity + Codex `codex_local` legacy 跑通 3 轮） |
| **A07** | 轮询自动发卡；正式交接与正式批准证据、撤回作废、点击实时复验与零越权 | **未满足（受 [`#25976`](https://github.com/paperclipai/paperclip/issues/25976) 影响）**：Discord 无确认按钮与已审 SHA/TTL 绑定，人类 Web UI 审批死锁 | **离线有限场景通过**：`a06-a07` (A07)、`independent` (P1-03)、`codex-r2` (R2-1)、`codex-r3-approval` (control + R3-01/R3-02/R3-03)、`p1-regressions` (P1-03)、`r2-regressions` (R2-01/R2-04)、`r3-regressions` (R3-01/R3-02/R3-03 共 6 项)。覆盖正式交接分离、正式审查批准证据（含 `completedStageIds`/`lastDecisionOutcome` 与拒闲聊）、同步早退前与点击前实时重拉全量根评论核验撤回/换版/并发点击/读取失败闭合，坚持 `expectedExecutionStageId`+`expectedExecutionStageAttemptId` 与默认无冒签降级 | **UNTESTED LIVE**（需真实 Discord 按钮交互与人类个人 Paperclip 凭证实测） |
| **A08** | 禁用 Muse 本地独立工作；启用门禁与撤权/远端停机分账 | **核心协议原生满足（实验未联调）**：存在 `#21115`/`#23504`，无 Discord 简报脱敏门禁 | **离线有限场景通过**：`a08-muse-gate` (4)、`r3-regressions` (R3-10 Muse `{ binding: null }` 与 `204 No Content` 防崩溃)。覆盖默认禁用三 Bot 独立跑通、就绪联检、拦截源码/密钥、三段独立撤权/停机/清理审计（注：真实启用前须按 `compatibility.md` §3.2 对齐 3 处 `.strict()` 写载荷） | **UNTESTED LIVE**（无公网裸 HTTPS 入口与真实个人 Muse 账号） |
| **A09** | 四客户端并发/乱序到达 + 空正文先到 + 中途崩溃续跑 + 串内单 `@Codex` 精确委派路由 | **未满足**：按 `(endpointId, providerEventId)` 去重（双提及建 2 单）、空正文写占位词、串内 `@Codex` 唤醒全员 | **离线有限场景通过**：`a09-a11` (A09)、`independent` (`[1,1,2,0]`)、`codex-r2` (R2-3)、`r3-inbound` (R3-06)、`p1-regressions` (P1-01)、`r2-regressions` (R2-03)、`r3-regressions` (R3-06)。覆盖单飞归并 + SQLite 持久租约、空正文不抢占、引用/角色过滤、已核验委派映射及查询瞬时故障零重复子任务 | **UNTESTED LIVE**（需真实 4 Gateway 客户端并发到达实测） |
| **A10** | 真实四 Bot `message.author.id` 核身与防伪造 | **部分满足**：共享串无法由非开串 Bot 本人发帖 | **离线有限场景通过**：`a09-a11` (A10)。覆盖四独立应用 `author.id` 一一对应、正文冒充不改来源、Webhook 仿冒丢弃、非 Paperclip Bot 无法受理命令或审批 | **UNTESTED LIVE**（需真实 4 Discord App 同串消息抓包核对） |
| **A11** | 单 Bot 与管理 Bot 故障隔离、Gateway `READY`/`RESUMED` 恢复门禁、稳态自愈与零未捕获异常 | **部分满足**：缺管理 Bot 告警/运行期受控恢复、缺共享串非开串队列、缺唯一 `assignedAgentId` 索引 | **离线有限场景通过**：`a09-a11` (A11)、`p1-06-fault-isolation` (7)、`codex-r3-gateway` (R3-09)、`r3-regressions` (R3-09 3 项)。覆盖启动期硬拒绝、单 Agent Bot 降级隔离、管理 Bot 恢复严格等待当前会话 `READY`/`RESUMED`（`gatewayReadyTimeoutMs` 超时退避、延迟 `4014`/`4004` 抑制重连、0 假在线/0 提前回补）、过期交互 `401` 不误隔离、`runPollTick()` 健康态自动建单与入站恢复、零 `unhandledRejection` | **UNTESTED LIVE**（需真实单 Bot 与管理 Bot 断网、令牌异常、真网 Gateway `READY`/`RESUMED` 演练） |

---

## 4. 分环境与真机生命周期状态总表（诚实披露边界）

| 验收维度 | 当前状态 | 证据与未验证边界说明 |
| --- | --- | --- |
| **离线有限场景（上游基线）** | **离线已复现（历史基线，Round 4 未重跑）** | Paperclip `v2026.1221.0`（`f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7`）：13/13 套件，283/283 通过（0 跳过，离线仿真） |
| **离线有限场景（本仓库 Round 4 适配层）** | **离线有限场景通过（`2026-12-25`）** | 17/17 套件，99/99 通过（原有 24 + Codex 7 套件 22 + P1/R2/R3 回归 53；0 跳过，0 `$TMPDIR/pdt-*` 泄漏，0 `unhandledRejection`） |
| **真实 Discord 4-Bot 联调（A01–A11）** | **真实平台未测（`UNTESTED LIVE`）** | 需 4 个独立 Discord Application、受限私有频道最小权限矩阵、`verify-bindings` 实测与真实 `message.author.id` 抓包（见 [docs/operations.md](operations.md) §2） |
| **手机端 Discord UI（iOS / Android）** | **真实平台未测（`UNTESTED LIVE`）** | 需真机实操 `/task`、直接 `@` 成员、追问或 `/note`、长文分段阅读、慢后端 Deferred ACK 旋转提示、固定 `err-<8hex>` 错误文案与审批卡片交互 |
| **真实 429 限流与真实 Gateway 生命周期** | **真实平台未测（`UNTESTED LIVE`）** | 需真实 Discord 全局/路由 429 桶及真网 `@discordjs/ws` 跨天 `READY`/`RESUMED`/断线重连演练 |
| **真实 Paperclip Runner 凭据与额度（Antigravity / Codex）** | **真实平台未测（`UNTESTED LIVE`）** | 需本机真实 Paperclip `v2026.1221.0` + Antigravity（`agy acp 1.5.19`）+ Codex（`codex_local` legacy 缓解 `#22494`）实测授权、额度、3 轮返工与 §3.2 真实线协议路径 |
| **真实 Meta Muse 联调（A08）** | **真实平台未测（`UNTESTED LIVE`）** | 默认关闭；需先对齐 `compatibility.md` §3.2 3 处 `.strict()` 写载荷，并在独立批准的已认证裸 HTTPS 公网入口下实测配对、`receiverContactAt`/`verifiedReplyAt` 与撤权/停机分账 |
| **macOS 锁屏 / 休眠 / 断网重连恢复** | **真实平台未测（`UNTESTED LIVE`）** | 需在授权测试机上分别实测锁屏、休眠唤醒与 Wi-Fi 断网恢复后的双向回补与补发回执 |
| **macOS 登录后 LaunchAgent 进程恢复** | **真实平台未测（`UNTESTED LIVE`）** | `~/Library/LaunchAgents`（`LimitLoadToSessionType = Aqua`）在人类登录桌面后拉起并执行 `recoverOnStartup`，尚未真机实测 |
| **macOS 未登录冷重启（Unattended Cold Boot）** | **真实平台未测（`UNTESTED LIVE` · 明确架构边界）** | 未登录冷启动**不会**拉起用户级 LaunchAgent，且本方案**严禁自动登录与 root LaunchDaemon**；须由人类登录后自动恢复（未经授权不得重启测试机） |

---

## 5. 模块化 SDK 复用与 14 个自研文件移除条件索引

Round 4 保持已锁定的官方模块化 Discord SDK（`@discordjs/rest@2.6.3`、`@discordjs/ws@2.0.4`、`discord-api-types@0.38.55`）与原有 14 个 `src/*.ts` 模块边界不变（0 新增依赖、0 新增源码文件、0 新增 SQLite 表）。全部 **14 个 `src/*.ts` 文件**（合计 `17,872` LOC，相对 `ca01248` `15,738` 行净增 `+2,134` 行用于闭环 R3-01..R3-11，且 `src/outbound-sync.ts` 净减 `-48` LOC 并删 5 处死代码）均已在 [docs/compatibility.md](compatibility.md) §6 逐一完成复用复审与 7 项强制留档：

| 台账模块（见 `docs/compatibility.md` §6.2） | 源文件（实测 `wc -l`） | 核心职责与 Round 4 变更 | 上游覆盖后移除条件 |
| --- | --- | --- | --- |
| **模块 1** | `src/config.ts`（607，±0） | 配置校验、回环限制、4-Bot 唯一绑定、无泄露自检（保持不变） | 上游原生支持多 Bot 共享频道组唯一约束与默认拒未链接用户，重跑 A04/A08/A10/A11 通过后移除 |
| **模块 2** | `src/redaction.ts`（282，+32） | 脱敏、禁自动提及、无附件 2000 字拆分、来源指纹 + R3-10 `formatSafeInternalError`/`formatPublicBackendError(correlationId)` | 上游补齐全路径 `allowed_mentions: { parse: [] }`、纯文本拆分、来源比对与公开错误隔离，重跑 A04/A05 通过后移除 |
| **模块 3** | `src/store.ts`（2,829，+101） | Node 24 `node:sqlite` 10 表不变，幂等增 2 列（R3-05 分离 REST 游标、R3-11 `/task` 恢复载荷）+ R3-02 `clearReviewedHandoffState`；删 2 死方法 | 上游原生具备全局并发去重、多 Bot 共享串队列、分离 REST 游标回补、已审 SHA 确认、委派映射、建单恢复与原子讨论分派后归档移除 |
| **模块 4** | `src/paperclip-client.ts`（953，+34） | Paperclip `v2026.1221.0` 公开 REST 薄封装 + R3-10 `PaperclipApiError.detail` 隔离与 Muse `{ binding: null }`/`204` 防崩溃 | 上游拆分不含 `three` 的轻量 Board 客户端或整体替代 P4 适配层后移除 |
| **模块 5** | `src/discord-client.ts`（1,777，+193） | `@discordjs/rest@2.6.3` + `@discordjs/ws@2.0.4` + `discord-api-types@0.38.55` + R3-09 `waitForReady(timeoutMs)` 每代就绪门禁、`verifyBotIdentity` 不提前置 `online`、`respondToInteraction` `treat401AsBotAuthFailure: false` | 上游支持管理 Bot 独占命令（含 Deferred ACK）、共享串按 `authorAgentId` 选 Bot 发帖、全路径 `allowed_mentions: { parse: [] }` 及 REST 入站回补后移除 |
| **模块 6** | `src/muse-gate.ts`（313，±0） | A08 Muse 默认关闭门禁、简报源码/密钥拦截、撤权与停机/清理分账（保持不变） | 上游 Muse 退出实验、修复 `#21115`/`#23504` 并内置数据边界，重跑 A08 通过后移除 |
| **模块 7** | `src/coordinator-context.ts`（1,420，+628） | 集中全部跨模块公共辅助（分页/可分享/正式交接/正式批准/阶段检测/终态/实时范围守卫）+ R3-06 四态 `resolveVerifiedDelegatedChildTask`；删死代码 `extractHandoffShas` | 上游原生支持共享串多参与者精确委派关联、统一唤醒回执与实时范围守卫后移除 |
| **模块 8** | `src/inbound-router.ts`（1,678，+161） | P1-01 并发租约 + R3-04 三入口统一 `verifyLiveIssueScope` + R3-05 分离 REST 扫描游标 `lastRestScannedDiscordMessageId` + R3-06 查询故障保映射 | 上游原生支持全局并发去重、全入口项目范围守卫、精确委派 `@Bot` 路由与分离游标入站回补后移除 |
| **模块 9** | `src/outbound-sync.ts`（1,290，**-48**） | **净减 `-48` LOC**：收敛至 `coordinator-context.ts` 并删死方法 `recoverOnStartup`；闭环 R3-02 早退前检测交接/批准撤回与 R3-03 正式审查证据门禁 | 上游修复 `#25170`/`#13591`、支持多 Bot 共享串队列、正式交接/批准/撤回同步与对账后移除 |
| **模块 10** | `src/approval-workflow.ts`（3,916，+676） | R3-01/02 点击前实时全分页根评论核验、撤回清理与 `handoffCommentId === null` 对称 + R3-04 `/note` 实时范围守卫 + R3-07/08 全分页可分享讨论对账 + R3-10 公开错误隔离（`err-<8hex>`）+ R3-11 `/task` 分步租约恢复 `recoverPendingTaskCreations`；删重复辅助 | 上游修复 `#25976` 并提供管理 Bot 独占命令（含 Deferred ACK）、已审 SHA/TTL 实时复验确认流与可靠讨论控流后移除 |
| **模块 11** | `src/coordinator.ts`（176，+17） | 编排薄门面，串联启动恢复（首位接入 `recoverPendingTaskCreations`）并向 `runPollTick()` 暴露建单/入站自愈方法 | 模块 7–10 全部退场后同步删除 |
| **模块 12** | `src/cli.ts`（1,681，+324） | `self-check`/`verify-bindings`/`start` + `BotSupervisor` R3-09 `gatewayReadyTimeoutMs` 就绪门禁（仅 `READY`/`RESUMED` 完成一次恢复）+ `runPollTick()` 稳态建单/入站自愈 | 上游覆盖全部多 Bot 缺口并停用 P4 适配层后随 LaunchAgent 一并移除 |
| **模块 13** | `src/types.ts`（938，+16）、`src/index.ts`（12，±0） | 编译期强类型契约接口（新增 `GatewayReadyResult`/`SlashTaskRecoveryPayload`/上游 `ExecutionState` 字段，删死类型 `BotFaultEvent`）与纯 barrel 导出 | 模块 1–12 全部退场后随整个 `src/` 一并删除 |
