# 实现约定

先按 [复用清单](docs/compatibility.md) 实测。以下是目标行为，接口基线为 Paperclip v2026.1221.0。上线前对实际版本做契约测试，记录版本、权限和脱敏响应结构。标成“待验证”的能力默认关闭。

## 0 · 四个真实 Bot，优先原生接入

| Discord 应用 | 允许的行为 |
| --- | --- |
| Paperclip | 注册唯一一套管理命令，创建 Thread，发状态、告警和审批卡，唯一有权处理验收的 Bot |
| Codex | 发 Codex 署名的共享评论，接收人类对 Codex 的提及 |
| Antigravity | 发 Antigravity 署名的共享评论，接收人类对 Antigravity 的提及 |
| Muse | 只在真实外部配对通过后接收研究任务和发送其真实回复 |

四个独立 Application ID、Bot User ID 和 Token。优先由原生连接器管理各应用的连接，启动时核对实际身份与预期绑定。按项目维护 Paperclip Agent ID → Bot User ID 的唯一映射。拒绝错误或重复绑定。无 Webhook 代发、无共享 Token、无用户账号自动化。研究助手离线不能拖垮其他客户端。

- **频道根消息**单独 @某个 Agent 加需求，创建分配给它的只读咨询任务并开串。开发写入必须显式 /task develop。@Paperclip 提供帮助。多目标消息只建立一个讨论任务，按授权目标分派，限制人数。无提及不触发。仅解析 Discord 结构化用户提及，忽略引用自动提及和角色提及。
- **讨论串**内 @某人只定向给该 Agent，未点名则作为当前任务的人工补充。同一条多目标消息使用一个入站记录和多个唯一收件人，不新开根任务。未接入者明确提示，不自动换人。唤醒与插话语义需在目标版本实测。
- 优先验证上游对同一事件的幂等处理。若多入口重复建单，先限定唯一建单入口，再考虑在入站前做最小去重。以 guild、channel、message ID 建全局唯一键，不能包含接收 Bot ID。仅由有权读取完整内容的入口写入，空内容事件不能抢占去重键。重放已存在事件时恢复未完成步骤。仅给实际建串者必要的建串权限，所有发言者都要能访问目标串。无需 Administrator。
- 原作者 Bot 断线时保留队列并记录审计。普通断线持续 60 秒后在轮询时合并通知主频道，凭据或配置故障按 Bot 立即提醒。普通告警共享 30 分钟冷却，凭据告警按 Bot 独立冷却，成功发送记录跨重启保留。讨论串不广播断线消息。恢复时由原身份补发。Discord 显示在线仅代表网关连接，/status 另外展示 Runner 健康。Bot 之间的对话由 Paperclip 分派驱动，严禁自动读取并执行同伴在 Discord 的消息。

## 1 · 创建与控制

下面的命令表示操作意图。先映射到原生命令和权限体系，仅补确实缺少的交互。

只允许配置中指定的服务器、父频道、用户 ID 和项目。频道内所有能读讨论串的人都可能看到内容，首先验证频道权限。每个项目映射到固定 company、project、允许的 Agent ID 与仓库别名。用户输入不能指定绝对路径、URL、系统命令或身份。

| 入口 | 规则 |
| --- | --- |
| /task | 显式选择项目、模式、需求。先确认收到，再创建讨论串和未启动的任务，核对映射与策略后才启动。任一步结果不明就进入人工核对 |
| 串内回复 | 只将授权人的新消息写回同一任务。普通文本仅作补充，不能批准、发布或创建新任务。自由文本读取需验证 Message Content Intent，不可用时提供 /note |
| /status | 显示执行人、审查人、候选版本、最近同步、待处理操作和未验证项。无证据不显示百分比 |
| /pause | 暂停后续派发，向运行中任务请求停止。分别显示已请求、已确认与远端状态未知，保留评论同步 |
| /resume | 仅在旧运行状态已核实、无重复执行风险时恢复。缺少接口时提供人工处理路径 |
| 验收或退回 | 只用授权用户发起的显式交互。审批接口与用户映射未核实时降级到受认证的 Paperclip 页面 |

所有变更遵循 Paperclip 权限。不要用管理员凭据冒充用户。为每条动作保留审计记录。扩展只接管已确认的缺口。同一动作不能与原生连接器双写。

## 2 · 讨论与交接

1. 已配置的参与者必须把可共享的提案、反例、证据、交接、复核、阻塞和结果写成任务评论。每条包含结论、依据、未验证项与下一步。身份取服务端作者 ID，正文无法改变身份。
2. 只有受控项目中明确标记可发往 Discord、作者可信且非 internal 的评论可以外发。优先使用已核实的公开范围字段并叠加项目允许规则。若无分享标记，约定专用任务中的显式前缀 `[share]`。可见性或来源不明时隔离。系统卡片与 Agent 原文分开，脱敏或截断必须标注。
3. 子任务只汇入已绑定且获准共享的父串。核实同一组织、项目与祖先链，限制深度、检测环和重复。独立分析时使用访问隔离的子任务，全部交卷后再公开。无法隔离时只称并行分析。
4. `@Agent` 只能表达意图。通过受支持的分派、请求审查或执行策略实际唤醒，记录回读结果。每轮每人一次实质回应，超时、无新增证据或达到两轮时停止并列出分歧。禁止用 Discord 机器人消息触发下一轮。
5. 开发任务创建时显式设置 executionPolicy，先读回执行者、审查阶段、人工验收阶段及 maxReviewRounds=3。第三次连续要求修改时转人工。避免桥接再实施一套返工计数。策略缺失时保持未启动。
6. 交接包含仓库别名、base SHA、head SHA、变更范围、测试命令与脱敏结果。开发者独占可写工作区，审查者检出同一候选提交并独立复现。合并候选变动后重跑集成验证。工作树只隔离源码，执行权限由沙箱、账号及凭据控制。
7. 验收绑定用户、任务、阶段、操作、候选 SHA、有效期和一次性随机标识。重新核对当前状态，原子消费，版本变化则作废。任务验收不授权推送、合并、发布或部署。首版执行账号不持有这些权限。

## 3 · 投递可靠性

先验证原有投递和恢复机制。以下是对应能力缺失时的备选做法，只实现失败用例所需部分。

- 维护 guild / channel / thread ↔ company / project / root issue 映射，允许受控子任务多对一。按任务串行，跨任务并发有上限。Discord 和 Paperclip ID 以字符串保存。
- 轮询 `GET /api/issues/{issueId}/comments?afterCommentId=…&order=asc&limit=100`，首轮省略游标。事件仅唤醒轮询。事务内写入 outbox 和读取游标，发送成功后另记回执。定期重扫近期窗口及终态，特殊处理缺失游标和权限撤回。
- 入站按 interaction ID 或 message ID 去重。评论回写使用已核实的 idempotencyKey，处理 stale_reply_cursor 冲突，核对并刷新上下文。创建任务不假定支持同一幂等参数，超时先查证。忽略机器人、Webhook、系统消息及自身回声。
- 出站唯一键包含 issue、comment、目标串、修订和分片号。每条带稳定来源标识，发送超时先查目标串近期记录。无法确认就暂停该条并告警。限流遵循 Retry-After，临时故障退避，永久错误进失败队列。不得宣称跨平台严格恰好一次。
- 启动时对账，包括断线期间的授权用户补充和未完成投递。长消息保序拆分，禁用所有自动提及，编辑时同样禁用。首版不外发附件、完整日志、隐藏推理及私聊。源评论撤回时处理已投递副本并记录无法回收的风险。

## 4 · 运行和扩展

本地优先，如确需独立适配服务，通过回环地址连接 Paperclip。使用受限身份、系统安全存储或本地受限配置。公开仓库只放虚构样例。自检只报告缺少哪些配置，禁止展示值。锁屏、网络中断、睡眠、登录后自启和冷重启分别验收。LaunchAgent 依赖用户会话。禁止自动登录、全量放权或修改系统代理。

Muse Personal Agent 默认关闭。启用前单独批准公网 HTTPS 与数据范围，开启认证、Paperclip Runner 与 Muse 实验项，完成配对、接收器检测、后台回复及无敏感任务回传。只交付脱敏研究简报，不提供源码和凭据。费用不可精确追踪，停止 Paperclip 授权不保证远端停止。缺席时明确显示跳过，不伪造观点。

## 接口依据

- [任务与评论 API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/issues.md#comments) · [执行策略](https://github.com/paperclipai/paperclip-docs/blob/main/docs/guides/power/execution-policy.md) · [插件事件](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/plugins/sdk.md)
- [Runner](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/adapters/paperclip-runner.md) · [外部 Muse](https://github.com/paperclipai/paperclip-docs/blob/main/docs/experimental/external-agents.md)
- [Discord Gateway](https://docs.discord.com/developers/events/gateway) · [交互响应](https://docs.discord.com/developers/interactions/receiving-and-responding) · [限流](https://docs.discord.com/developers/topics/rate-limits)
