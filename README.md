# Paperclip Discord Team

[Mac 本机开发、原生会话接手与逐次审批](runtime/DEPLOYMENT.md#直接操作本机项目) · 支持 Codex App Server 和 Antigravity ACP。

## 多 Bot 团队运行版

[部署与配置](runtime/DEPLOYMENT.md) · [回归工作流](.github/workflows/verify.yml)

单个 Discord Gateway 复用现有 TypeScript 协调器和 SQLite 存储。Paperclip 提供任务与审批入口，Codex、Antigravity、Muse、OpenClaw、两个 Dot 身份和可选的 [Grok Bot](runtime/DEPLOYMENT.md#接入-grok-bot)可分别参与讨论。开发执行和独立测试由 Codex 与 Antigravity 分担。先审计划，再对指定提交确认合并。原有四 Bot 文档描述基础模式，扩展身份按需启用。

使用 Node 24、pnpm 10 和 Python 3。在干净的 Git 工作区执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm verify
# Apple Silicon macOS 上额外验证 Seatbelt、Xcode Python 与 Homebrew node@24
pnpm test:mac
scripts/stage-team.sh ../team-release
```

### 直接给成员派活

在已配置的私有父频道使用真实的 Discord 成员提及。下面的项目名需要预先绑定。

- `@Codex 审核一下 demo-app 最新的 PR` 会自动从绑定仓库读取提交、CI 和脱敏差异。可改为 `@Antigravity review demo-app PR 42`。大 PR 按文件清单分批审查，显示进度、脱敏与非文本数量，全部批次返回后发汇总和逐批原文。
- `@Codex 修复 demo-app 的导出并跑完整测试` 会提供开工卡。也可以用 `@Antigravity 本机 demo-app 需求` 精确选项目。确认后在真实目录使用原生工具。多项目歧义请拆成独立请求。
- `@Muse 用云电脑检查公开页面并报告依据` 或直接提及任一 Dot。独立的临时编程验证可用 `@OpenClaw 云端实验 写一个 Python 函数并测试`，不操作项目仓库。云端使用各自账号提供的工具。发起人直接交办的任务和代理转述的材料有不同权限。

### 在本机项目中并行开发

在[部署指南](runtime/DEPLOYMENT.md#本机团队并行开发)登记可信目录后，在私有父频道发送「本机项目」，查看每个别名支持的模式和缺少的配置。选择能运行团队检查的项目，用 Discord 成员选择器实际提及一位负责人。

> @Codex 本机团队 demo 为校验结果增加 TypeScript 汇总与 Python 报告，约定 JSON 格式，分别补测试并运行完整项目检查。

1. 省略文件清单时，本机作者可在固定 Git 提交中查找相关符号、测试和依赖，补查后提出分工。也可自行指定 `Codex[src/summary.ts,tests/summary.test.ts] Antigravity[runtime/report.py,runtime/test_report.py]`。原工作区未提交的改动不进入团队候选。
2. Codex 和 Antigravity 固定担任两位作者。负责人按范围和风险从 OpenClaw、两个 Dot 和 Muse 中邀请独立评审。要全部参加，在需求中写「全员」。参与者同意同版计划后，由发起人核对文件、测试命令和交付目标并确认开工。
3. 两位作者并行开发、交叉审查。可修复的测试失败最多自动返修两轮，每轮重新互审和测试。原生命令需单独批准。独立评审按验收标准和结果摘要投票，全部通过后交付本机分支。显式配置 GitHub 的项目可发布 PR，合并另行确认。测试范围由探测到的脚本或[项目配置](runtime/team-projects.example.json)决定。

在父频道发送「任务列表」回到最近的任务，在串内发送「任务面板」「测试结果」「差异摘要」或「会话接手」。团队会话保存在隔离目录。要直接修改工作区并续聊，请用「@Codex 本机 demo 需求」。反重力可通过官方 Hub 接手原会话。单人模式也可在 Mac 本地绑定桌面会话，交替使用。详见[会话与恢复](runtime/DEPLOYMENT.md#会话与恢复)。

### 其他入口与设置

- 直接点名可指定「@反重力 负责实现，@Codex 负责测试」。普通同串追问保留原审批。「调整 增加空输入测试」继承目标，新计划需重新确认。「无需委派」禁止自动派单。
- [六人验收、Hub 续聊与重启恢复](runtime/DEPLOYMENT.md#单次点名与六人验收) 支持单独提及一位负责人。公开 ESM 纯函数可追加四位评审各自设计的可执行用例。
- 远程仓库示例为「@Codex 请开发：owner/demo src/example.mjs tests/example.test.mjs …」。此远程入口限定一对实现和测试文件。跨模块项目请用「本机团队」。独立文件验证需至少两个测试能检出失效实现，项目 CI 由 GitHub Actions 另行检查。副作用型函数和依赖完整工程的变更应单独审查。
- 参照 `runtime/github-policy.example.json` 配置私有 `github-policy.json`。用 `workflowPaths` 将仓库全名映射到 `.github/workflows/verify.yml` 可强制同提交检查。发布中断后在原串发送「重试发布」，只恢复已审查的原始提交。合并通知失败只重发通知。
- 使用 `PDT_CODEX_BIN`、`PDT_AGY_BIN` 指定 CLI 绝对路径。模型面板按模型列出可用档位，NEON 的「极高」和「超高」都指 xhigh。

## 基础适配器与历史验收

在一个 Discord 讨论串里，看到不同 Agent 如何提出方案、质疑证据、修复问题并交给人验收。

[第五轮交接](docs/codex-review-handoff.md)记录 Paperclip `v2026.1221.0` 基础适配器的历史验收范围。下文的四个身份指基础模式。多 Bot 运行版的配置和限制见[部署指南](runtime/DEPLOYMENT.md)。

[交给 Antigravity 开发](ANTIGRAVITY.md) · [实现约定](DESIGN.md) · [验收矩阵](ACCEPTANCE.md) · [运维与真机联调手册](docs/operations.md)

## 实现原则

[上游复用台账与缺口记录](docs/compatibility.md) · [开发约定](AGENTS.md) · [上游基线校验脚本](scripts/verify-upstream-baseline.sh) · [配置与提示词模板](configs/paperclip-team.example.json)

先配原生连接器和 Runner，跑现有测试，再用本仓库的验收场景找差距。能用配置完成就只交付配置和测试。四个身份是产品要求，进程数、框架和数据库按已验证的缺口决定。

## 手机上的一次任务

在受限文字频道向管理 Bot 提出「修复重复提醒，先复现再修改」。以下是目标交互，真实命令以接入版本为准。

> **任务台 · DEMO-42**　已创建讨论串。Antigravity 开发，Codex 独立复核。<br>
> **Antigravity · 提案**　准备按课程 ID 去重，同一门课只保留一条提醒。<br>
> **Codex · 质疑**　同一门课一周有两次课。只按课程 ID 会漏掉第二次，请增加这个用例。<br>
> **你**　保留两次课，另外验证跨天的情况。<br>
> **Antigravity · 交接**　改为按课程和上课时间去重。附候选提交、复现步骤及测试结果。<br>
> **Codex · 复核**　已核对该提交。跨天测试通过，设备通知尚未验证。<br>
> **任务台**　等待验收。可要求修改或确认任务完成，均不会发布代码。

显示 Agent 主动共享的原文、证据、争议和决定。摘要单独标记。不会把模型内部推理、私聊或所有工具日志搬进群里。

## 系统只有一个日常入口

```mermaid
flowchart TD
  U["手机或电脑 · Discord 私人频道"] <--> B["四个独立 Bot · 每个任务一个 Thread"]
  B <--> P["Paperclip · 任务、评论、分派、审查与验收"]
  P <--> A["Antigravity · 开发"]
  P <--> C["Codex · 独立复核"]
  P -. 可选外部任务 .-> M["Meta Muse · 研究"]
  A --> G["候选提交与测试证据"]
  G --> C
```

- **日常操作**只用 Discord。首次登录、配置、异常恢复和暂未验证的审批可能要打开 Paperclip 或提供商页面。
- **四个独立 Discord 应用和 Bot 用户**优先用原生连接器配置。Paperclip Bot 管理任务和审批，Codex、Antigravity、Muse 各自发送本人共享评论，可在成员列表直接 @。Muse 尚未接入时只启动前三个。一个受限文字频道即可，用普通讨论串，不依赖私信。每条消息只由一条路径处理。
- **Paperclip**保存任务事实和执行策略。优先使用现有持久化与消息记录。无需另一套管理面板或路由模型。
- **本机执行**先接 Codex 和 Antigravity。新建独立测试实例，保留旧环境。只在隔离仓库验收。受支持的登录与额度均须实测。
- **可选 Muse**指 Meta Muse Personal Agent。外部服务需要已认证的稳定公网 HTTPS 入口，使用前单独评估数据范围和网络方案。未启用时核心流程不依赖公网入站。

## 三种工作方式

| 模式 | 流程 | 结束条件 |
| --- | --- | --- |
| discuss | 两名参与者分别给出方案，再回应彼此的证据。可邀请 Muse | 最多两轮交叉讨论，仍有争议就交人决定。禁止写代码 |
| develop | 一名开发者、另一名审查者。默认 Antigravity 开发，Codex 审查，可互换 | 审查通过后等人验收。连续第三次要求修改转人工 |
| review | 对指定基线与候选提交独立复现、检查和测试 | 输出问题、证据、未测项，不改候选提交 |

## 哪些环节可能需要补充

[原生连接器](https://docs.paperclip.ing/connectors/discord/)适合用频道提及开启任务。一个连接绑定一个服务器和一个回答 Agent。文档没有保证所有跨 Agent 评论都回到原讨论串，社区还有[多阶段委派后缺失回报的个案](https://github.com/paperclipai/paperclip/issues/25170)。先验证当前版本。若仅缺跨身份回传，就只补该项，保留原生建单、授权与线程管理。

**首个里程碑**只做一条真实链路。创建任务 → 两名 Agent 留下可见评论 → 人在原串补充要求 → 重启相关进程后补齐遗漏。通过后再接自动返工、验收按钮与 Muse。完整约束见 [DESIGN.md](DESIGN.md)。

## 运维文档、模板与基线校验

- **兼容性与缺口台账**：[docs/compatibility.md](docs/compatibility.md)（已核验 `v2026.1221.0` 契约、283/283 官方离线测试证据、社区评估与最小 P4 适配层 7 项移除记录）
- **部署与真机联调手册**：[docs/operations.md](docs/operations.md)（四 Bot 最小权限矩阵、macOS 隔离配置、`#22494`/`#25976`/`#14819` 缓解、LaunchAgent 边界、Muse 门禁与 `UNTESTED LIVE` 清单）
- **配置与环境变量模板**：[.env.example](.env.example) · [configs/paperclip-team.example.json](configs/paperclip-team.example.json) · [configs/paperclip-agents.example.json](configs/paperclip-agents.example.json) · [com.example.paperclip-discord-team.plist.example](configs/launchd/com.example.paperclip-discord-team.plist.example)
- **角色提示词模板**：[antigravity-dev.md](prompts/antigravity-dev.md) · [codex-review.md](prompts/codex-review.md) · [discuss-participant.md](prompts/discuss-participant.md) · [muse-research.md](prompts/muse-research.md)
- **上游离线基线校验**：[`scripts/verify-upstream-baseline.sh`](scripts/verify-upstream-baseline.sh)（隔离临时克隆复现 Paperclip `v2026.1221.0` 官方 Discord 测试）

### Direct Mac sessions for a trusted Discord owner

For a personally controlled Mac, create a private `owner-tools.json` beside the deployed
`projects.json` (same macOS user, mode 0600). Use exact Discord snowflakes.

```json
{"enabled":true,"guild":"GUILD_ID","parent":"PRIVATE_CHANNEL_ID","initiator":"OWNER_ID"}
```

The account must also be an allowed human. A single mention such as
`@Codex 审查 demo PR #42` or `@Antigravity 本机 demo 运行测试` goes directly to
the selected native client in the bound checkout. Follow up in the project thread.
The owner path skips packaged reviews, voting and command cards. Each client keeps
its own session. Explicit 本机团队 jobs retain the team workflow.

This is full user-level access. Codex uses danger-full-access with approvalPolicy
never. Antigravity uses ACP with --dangerously-skip-permissions. The checkout sets
the initial directory only. Commands can reach other files, signed-in tools and
the network. Protect the Discord account like a remote terminal. The native prompt
reserves merges for the owner. Enforce that with repository branch protection if
a hard boundary is needed. Delete the file to disable future direct turns and
stop any active turn separately. Review output still passes Discord redaction.

### Discord 原生回复

在已配置的主频道或团队讨论串里，直接使用 Discord 的「回复」即可继续联系原消息的 AI，关闭「提及对方」也生效。正文明确 @ 其他成员时以正文为准。只有能核对同频道原消息和已启用 Bot 身份的回复才会自动选人。回复不会将被引用的内容当成新命令，也不会代替审批按钮。原有项目权限、停止指令、附件和会话规则照常生效。离线期间的隐式回复不补执行。

### Qwen4 通用助手（可选）

在私有主频道点名 `@MatchAll Qwen4` 可进行日常问答。后续消息共用一个助手串，不挂载仓库。指定 `@MatchAll Qwen4 本机 项目名 需求` 会回到绑定项目。原项目串支持以下用法。

| 消息 | 执行方式 |
| --- | --- |
| @MatchAll Qwen4 解释这个项目 | 根据最近六段可共享记录和项目记忆回答，按需查 Git HEAD |
| @MatchAll Qwen4 修复脚本并运行测试 | 从当前提交创建独立 worktree，挂载 Pi 的 read、edit、write 和 Bash |
| @MatchAll Qwen4 检查未提交差异 | 读取已跟踪的暂存及未暂存差异，排除隐藏或常见敏感路径、子模块及未跟踪文件。超出 400 文件或 32000 字符时停止 |
| @MatchAll Qwen4 审查 PR #123 | 逐批审查固定版本的全部文件和关联上下文。可同时点名 Codex、反重力或已授权的 Grok 进行独立审查 |
| @MatchAll Qwen4 停止 | 停止本串任务。已执行的命令和外部操作不会撤销 |
| @MatchAll Qwen4 恢复 补充要求 | 在最后一个确认执行结束的断点继续同一任务。命令结果未知时不重放 |
| 自动分配 需求 | 简短普通请求给本地助手。开发、PR、跨模块等任务进入现有协调流程，由 Codex 或反重力按原有策略处理 |

项目串可附日志、文本和最多两张 PNG、JPEG 或 WebP，每件最多 4 MiB，文本总预算 16000 字符，长文本保留首尾。附件与正式 PR 审查分开发送。直接点名使用 Windows 有线模型，无自动云端转发。共享推理按轮排队，当前推理结束后依次优先服务直接请求、交互和修复、评审、记忆、分类。同级先到先服务。

开发任务最多 6 小时，其他单次 Pi 调用最多 30 分钟，每次最多 128 次工具调用。复用已有项目测试配置或自动发现的命令，在单独的候选副本验证。可修复的代码失败会触发一次返修。成功后保留本地 `qwen/<消息 ID>` 分支，自动清理无遗留文件的工作区。失败或有额外文件时保留工作区。桥接器不自动发布该分支，评审报告也不计为合并批准。

**权限边界**　仅限已授权的项目所有者。Pi Bash 使用 Mac 登录用户权限，工作区用于隔离变更，无法限制命令访问其他路径或网络。只在信任本机环境和有线推理对端时启用。避免把凭据放在项目、请求、日志和图片中。默认通用聊天、项目只读查询和 PR 审查不挂载 Bash。

**Mac 一般助手**　要在无项目的助手串使用本机工具，请给已有的私有 `owner-tools.json` 增加 `"qwenDesktop": true`，保留原来的 owner、服务器、频道绑定和 0600 权限。本人在私有主频道或原助手串直接 @ 独立 Qwen4 生效。文本快捷方式、自动分配和项目审查无法开启桌面。关闭开关前先在原串 @Qwen4 停止。已执行的动作不会回滚。

- 例如「@MatchAll Qwen4 看看我桌面上有哪些文件，只按类型计数」「@MatchAll Qwen4 打开 Safari，在指定窗口查看网页」。无需切换项目。文件工具和命令使用 Pi，当前目录为登录用户主目录，能访问该账号可访问的文件和网络。请保护 Discord 账号和该私有频道，避免要求它执行网页或文件中的陌生指令。
- 复用 PATH 中的 Peekaboo 4.11 和现有 Bridge。用 `peekaboo permissions status` 核对录屏和辅助功能。访达目录权限还取决于实际运行桥接器的进程，首次访问请在 Mac 处理系统提示。GUI 要求图形会话可用。仅需文件和命令时可不安装 Peekaboo。
- 视觉需要有线模型支持图像输入。指定窗口或显示器的画面会传到配置的 Windows 推理服务，可能包含个人信息。专用 screen 工具临时文件用后清理，长边最多 1280 像素，后续轮次仅携带最新工具图。Discord 只收到文字及进度，可能包含模型描述的画面内容。未替用户安装浏览器扩展。Pi 进程按请求退出。

**部署**　在部署目录的独立 `pi-harness` 内准备 `package.json`（初始内容为 `{"private":true}`），在该目录运行

```sh
npm install --prefix "$PWD" --ignore-scripts --save-exact @earendil-works/pi-agent-core@1.12.0 @earendil-works/pi-ai@1.12.0 @earendil-works/pi-coding-agent@1.12.0
```

复用私有 `coordinator.json` 的 local 配置及 Windows 钥匙串凭据。将 Bot 用户 ID 写入私有 `team-bots.json` 的 qwen 字段，Token 由已有钥匙串读取器以 DISCORD_BOT_TOKEN_QWEN 获取。授权查看频道、阅读历史和在子区内发言。用 `python3 bridge-team.py muse-check` 检查后重启现有桥接进程。开发验证时设置 `PDT_PI_HARNESS` 为 Pi 安装目录的绝对路径，可额外运行真实 SDK 与命令测试。
