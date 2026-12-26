# macOS 团队入口

此目录包含可安装的适配器源码。先在独立目录构建并通过离线测试，再部署到用户专用且权限为 0700 的运行目录。下文所有相对路径均以该运行目录为准。

- 将本目录下的运行源码、`model-catalog.json`、`start-bridge` 和 `agy/run.py` 安装到对应位置。只更新文件，保留既有数据目录。
- 将仓库的 `configs/paperclip-team.example.json` 安装为 `paperclip-team.example.json`，将编译后的 TypeScript 模块安装到 `build/`。Node 24 必须能从安装目录解析锁文件中的运行依赖。不要依赖开发仓库内的临时依赖链接。
- 参照 `deployment.example.json` 创建本地 `deployment.json`。所有本地元数据文件设为 0600。不要将真实文件纳入仓库。Discord 只允许配置中的私有频道与其讨论串，由服务器所有者操作。
- 在 macOS 登录钥匙串中，用 `keychainService` 作为服务名，按各 Bot 的 `tokenEnv` 字段存放相应凭据。另需 `PAPERCLIP_BOARD_TOKEN`。可选的外部 Bot 账号名为 `DISCORD_BOT_TOKEN_OPENCLAW`、`DISCORD_BOT_TOKEN_DOT` 和 `DISCORD_BOT_TOKEN_DOT2`。绝不将密钥写入配置或提交到 Git。

## 连接已有服务

| 文件 | 用途 |
|---|---|
| `ids.json` | 本地 Paperclip 的 `companyId`、`projectId`、`codex`，最后一项为 Agent ID |
| `agy/agent` | 反重力 Agent ID，另保留可写的 `agy/sessions/`。如使用 Paperclip process 适配器，其脚本为 `agy/run.py`，CLI 安装在 `../agy/standalone/agy` |
| `team-bots.json` | 可选外部 Bot 用户 ID 映射，键为 `claw`、`dot` 和可选的 `dot2`、`grok` |
| `trial.json` | Muse 配对元数据，含 `companyId`、`agentId`、`projectId`、`userId`、`publicBaseUrl` |
| `../dotpc/dot.json` 与 `dot2.json` | 两个 Dot 分别配对，元数据为 `companyId`、`agentId`、`projectId`、`userId`、`resourceUrl`。与 `deployment.json` 的独立作用域及服务地址逐项核对 |
| `projects.json` | 将本机项目别名绑定到真实目录 |
| `team-projects.json` | 可选。覆盖自动发现的项目检查，并按需指定原生检查和 GitHub 目标 |
| `github-policy.json` | 发布到 GitHub 前按同名示例限定作用域 |

本地 Paperclip、隔离 Muse 和隔离 Dot 分别使用回环端口 43121、43122 和 43125。启动脚本也检查 Muse 网关的 43124 就绪接口。外部账号使用上游原生配对，独立钥匙串账号分别为 `MUSE_TRIAL_BOARD_TOKEN`、`DOT_TEAM_BOARD_TOKEN` 和 `DOT2_TEAM_BOARD_TOKEN`。不要将临时配对票据写入这些文件。

OpenClaw 通过预先验证过主机密钥的 SSH 别名访问现有远端。远端须已具备非交互式运行受信任命令的权限及 OpenClaw CLI。配置中的 `clawProvider` 和 `clawEnvName` 对应远端默认模型供应商及密钥环境变量名称。部署脚本不会创建账号、配置 sudo 或更新 SSH 信任。

## 检查与启动

`python3 -B -m unittest test_deployment` 只使用离线测试数据。安装到目标目录后运行 `python3 -B bridge-team.py muse-check` 会读取钥匙串并向真实服务核对身份和配对状态，不创建 Gateway。这个检查不能替代 Dot、OpenClaw 的实际回复测试。

确保已有 Gateway 停止且状态库已备份后，通过现有服务管理器启动 `start-bridge`，保持同一组 Bot 只有一个 Gateway。不要再并行运行单独的 CLI 入口。

## 本机团队并行开发

适合跨模块修改已有工程。若需要单个 Bot 在原工作区直接读写、执行命令或接手原生会话，请用下节的「本机」入口。只用远程仓库的一对文件做独立验证，见[单次点名与六人验收](#单次点名与六人验收)。

### 绑定项目并配置完整测试

1. 在运行目录的 `projects.json` 中登记可信 Git 根目录，例如 `{"demo":"/absolute/path/to/demo"}`。目录限制见下节。团队任务使用当前分支的 `HEAD`，忽略暂存、未暂存和未跟踪的改动。受版本控制的软链接会阻止创建快照。子模块须已在本机初始化且检出父仓库锁定的提交，仅供读取和测试，不自动下载或改写。
2. 发送「本机项目」查看别名、技术栈、可用模式及待准备项。未手动配置的项目由 [project_profiles.py](project_profiles.py) 读取已提交的清单、锁文件与测试入口，规划可识别的离线检查。自动识别的工程仅本机交付。Flutter 单栈项目在隔离副本离线准备并分析后，需本人逐次确认才可在另一临时副本执行 `flutter test --no-pub`，原生阶段外层不隔离网络与用户文件。其余自动检查均在沙箱内进行。若显示「单人」或「团队待准备」，按提示准备工具或参照[示例](team-projects.example.json)添加 `team-projects.json` 同名条目。手动条目优先，需写全本项目的检查。两个配置文件均由运行用户持有，设为 0600，禁止软链接。
3. 默认省略 `repo`，只在本机创建 `team/<任务消息 ID>` 分支，保留当前分支、工作区和暂存区。要发布 PR，在对应别名的对象内添加 `"repo": "example/demo"`，配好 GitHub CLI 和 [github-policy.json](github-policy.example.json) 中的仓库、所有者和 CI 工作流。本机提交必须等于目标默认分支的最新提交。确认开发会授权检查通过后推送分支并创建 PR，合并仍需单独确认。

`commands` 是按顺序运行的非空参数数组列表。每项从可执行文件名开始，参数逐个填写。它们来自项目探测结果或本机配置，不能从聊天指定任意命令。例子中的 `pnpm verify` 覆盖本仓库的类型检查、团队构建、Vitest、团队测试与项目测试。更换工程后，实际覆盖范围取决于该工程的脚本和配置。先在可信环境准备好离线依赖，按工程需要为项目副本、pnpm、npm 或 Cargo 离线缓存副本预留空间。可用空间不足时检查会中止。每条命令默认超时 1,800 秒。

- 默认在新临时副本中通过 macOS Seatbelt 断网运行，副本不带 Git 元数据。需要网络、未提交文件、仓库历史或私有环境变量的测试可能无法运行。
- 本仓库的 `pnpm test:mac` 会自行启动 Seatbelt，macOS 不允许嵌套。只有需要此类检查时，才在别名对象内添加 `"native": [["pnpm","test:mac"]]`。原生阶段会换用新副本和精简环境。如果首条命令与示例的离线安装完全相同，会先在沙箱内重复该安装。**原生阶段使用当前用户权限，外层不隔离本机文件和网络。** 核对候选差异、测试脚本和原生命令，再决定是否在 165 秒内批准该次执行。拒绝或超时会暂停。
- 只使用可与参与者共享的需求、相对路径、仓库和命令信息。两位作者通过本机 CLI 接收任务范围内的源码或片段与审查差异，须遵守模型提供商的数据规则。独立评审按角色收到测试摘要、变更统计和适用的测试场景标签，不接收原始日志。仅新开工卡明确说明、GitHub 仓库公开且身份与基线复核通过时，入选的 OpenClaw 可用现有只读工具读取脱敏的候选差异片段。读取回执由适配器校验。未发布的候选同样会被分享，请在开工前确认。不要填写凭据。

### 探索、快照与复核

省略作者文件清单时，运行器在固定 Git 基线上查找符号、测试、引用和最多两跳导入。本机作者可提出标识符补查，最终文件清单需人工审批。结果是有限的静态线索，动态加载和大型生成目录可能缺失。远端负责人可以选择评审，搜到的未选路径只提供给本机规划者。

未准备好测试或 Git 的项目可先发起只读团队规划，不会产生开工卡。没有 Git 且仅包含小型根目录 Python 文件、unittest 测试和可选 README 的独立目录可使用「团队副本」。仅复制所选范围的 Python 源码到本机独立仓库，交付分支在通知中的 `projects/.detached/` 下，原目录不会初始化 Git。

新版评审按候选指纹确认，要求每位成员写出具体理由。证据不足可明确提出 FIX。静态场景标签仅表示变更中发现相应线索，不代表实际覆盖。原生测试和交付授权均不因评审通过而扩大。

### 发起与验收

在已授权的私有父频道用 Discord 的成员选择器点名一位负责人。下例的方括号内只写相对于项目根目录的文件名。

> @Codex 本机团队 demo 增加校验统计报告。Codex[src/summary.ts,tests/summary.test.ts] Antigravity[runtime/report.py,runtime/test_report.py]。TypeScript 统计通过和失败次数，Python 把同一份 JSON 格式化为文本。约定字段和错误处理，覆盖空集和非法输入。

- 可以同时省略两份清单。选择 Codex 或 Antigravity 负责规划时，系统可根据需求从 Git 基线筛选相关相对路径供其参考，开发时再向本机作者提供受限的源码上下文。路径提示有长度和类型限制，请核对遗漏项。外部负责人不接收仓库探索清单。手动分配时两个列表均须非空，角色名紧跟左方括号，每个文件只能归一人。所有列出的文件都必须实际新增或修改。不要列只读参考文件。
- 超过 1,200 字符的本机团队提案会分条展示。确认卡包含全文摘要和首条链接。团队仍需在单次消息预算内阅读完整提案。超出 6,000 字符的输入预算时请按接口拆分任务。
- 支持多种 UTF-8 源文件和测试，例如 TypeScript、Python、Rust、Go、Swift、Java、Dart。路径最长 220 个字符，文件上限 200,000 字节。完整扩展名与目录规则见 [gitops.py](gitops.py) 的 `source_path`。不能删除、改名或编辑凭据、依赖目录和工作流配置。大文件按片段和唯一文本匹配编辑。
- 两位作者固定为 Codex 和 Antigravity，至少还要启用一位独立评审。负责人按文件数量、任务风险及可用身份邀请独立评审，可点名 OpenClaw、Muse 或两个 Dot。「六人」或「全员」要求四位评审都参加。全部参与者同意同版计划后，发起人在 24 小时内核对基线、文件分工、检查命令和交付目标并确认开发。
- 每位独立评审提出验收标准。两位作者分批并行开发、互审对方的实际差异，通过后运行项目检查。只有被判为可修复的失败才会将过滤后的诊断交给作者，最多自动返修两轮，重复的失败特征会阻止继续重试。修改不得越出获批文件清单。返修后重新互审、执行检查，涉及原生阶段时需为新候选重新批准。
- 命令通过数不等于断言数，请核对脚本的覆盖范围。独立评审依据验收标准和摘要分别表决，新版任务要求全部回复 `PASS 候选前12位 具体理由` 后才交付。GitHub 模式还需发起人核对 PR、提交与 CI，24 小时内单独确认合并。合并后仅在本机工作区干净、分支、来源与基线匹配且远端未继续推进等条件下尝试快进。若提示未确认快进，检查 Git 状态，不重复合并。
- 中断后先核实串内状态、已有分支或 PR。若提示可恢复，发起人可在原审批有效期内发送「重试发布」复核已有检查点。未保存完整候选的写入不会自动重放。出现阻塞意见、范围或基线变化时，重新提案并确认。

本机作者或 Muse、Dot 在表决阶段未返回结果时，发起人可在原串发送「重试表决」。本机仅重试当前版本未返回的表决，Muse 和 Dot 只读取任务原文与接收方均匹配的原始回执，最多两次，不延期、不重复远程派单、不改已有票。真实修订意见仍需新提案。

### 手机查看任务

直接发送下列文字，无需点名。面板按发起人与父频道筛选，只读取已保存记录。回复仍对所在频道或串的其他成员可见。

| 位置 | 消息 | 返回内容 |
|---|---|---|
| 私有父频道 | 任务列表 / `!tasks` | 最近 8 条任务的讨论串链接 |
| 原任务串 | 任务面板 / 进度 / `!status` | 当前阶段、已记录的进度与审批状态 |
| 原任务串 | 测试结果 / `!tests` | 团队候选的检查摘要 |
| 原任务串 | 差异摘要 / `!diff` | 文件变更摘要，省略源码 |
| 原任务串 | 会话接手 / `!handoff` | 已记录的本机启动器与交接目录编号 |

团队作者通过 Codex App Server 和 Antigravity ACP 保存各自的会话。等待本轮结束，在 Mac 的 `handoffs/<任务消息 ID>/` 找到对应启动器，详见[回到 Mac](#回到-mac)。团队会话使用独立目录，Codex CLI 以只读模式接手，反重力 CLI 以沙箱规划模式接手。客户端修改不会自动写入候选或原项目。团队不支持用桌面导入副本替换作者会话。

## 直接操作本机项目

本机模式与 GitHub 双人流程分开。它仅在管理员将别名映射到真实工作区后生效。用当前用户创建权限 0600 的 `projects.json`，内容例如 `{"notes":"/absolute/path/to/notes"}`。不能使用软链接目录、主目录、根目录或 /Volumes 下的目录。只登记可信项目，项目级配置、指令、构建脚本和原生工具可能影响执行。部署者需按本机情况检查各 CLI 的工具权限。

在私有频道发送「本机项目」列出别名。单独点名一个受支持的 Bot，例如：

- @Codex 本机 notes 修改解析器和相关测试，运行测试并汇报。
- @Antigravity 本机 notes 补充边界测试，运行 `python3 -B -m unittest test_notes`。
- 在原串发送「继续 增加空输入测试」或再次点名原 Bot。每轮都需要原发起人确认。切换项目或角色请另开一串。

确认后直接写入已有目录，没有自动 GitHub 推送。停止不会撤销已完成的文件操作。每个项目同一时间只允许一个桥接写入进程，请避免与桌面客户端同时修改同一文件。异常中断不会自动重放写操作。

### 原生权限与实时进度

运行目录应同时部署 team.mjs、live.mjs、launch.mjs、workspace.mjs、workspace.py、codex_native.py、agy_native.py 和 handoff.py，保留现有运行时依赖。使用客户端内置 Codex app-server 和支持 ACP 的 agy，必要时通过 PDT_CODEX_BIN 和 PDT_AGY_BIN 指定可信的绝对路径。更新前等待执行中的任务结束。

- Codex 使用 workspace-write、untrusted 和 user 审批。反重力复用 agy acp --sandbox、default 模式、session/load 和 session/request_permission。原生策略决定何时询问。安全工具可能直接执行。
- 按原生请求逐次确认命令或编辑，不从提示词提取授权。命令卡显示单行命令，编辑卡显示相对路径与摘要。文件内容不会作为补丁发送。凭据、长命令、未知请求、越界路径和提权请求会被拦截。过滤不能识别所有隐私内容，务必在私有频道中使用，切勿把密钥放进命令。
- 卡片绑定发起人、频道、项目、任务及进程。165 秒过期，每轮最多记录 20 个决定。拒绝、超时、重启均不会产生持续授权。若流程中断，先检查本机文件再决定是否续聊。
- 原生工作区每轮最多展示 120 个工具事件，每 14 行分页。进度消息按 Bot 身份编辑。调用不等同于成功。团队讨论展示成员请求、回执和公开发言。远端成员没有提供的内部步骤不会被推断。不会传送私有推理。

### 回到 Mac

单人模式在 `handoffs/<讨论串 ID>/` 双击启动器。Codex desktop 使用原线程深链，resume 使用 CLI。反重力 resume 按 UUID 恢复原会话。desktop 通过 ACP 回放原会话的工具记录，复制项目交接摘要到剪贴板，打开桌面应用，需手动粘贴并确认。不会写入桌面数据库。

[反重力官方 Hub](https://antigravity.google/docs/cli/hub/) 可用本机浏览器查看 CLI 工作区，历史与桌面应用分开。hub 启动器只供本人按需运行。请勿分享带认证片段的本地链接。Hub 按上游规则信任打开的项目，不继承桥接进程的沙箱和审批。只打开可信工作区。结束后按 Ctrl+C。另见[官方会话导入文档](https://antigravity.google/docs/search/)。

## OpenClaw 实时进度

沿用经主机密钥校验的 SSH 和隔离的 `openclaw agent exec --json`。已验证 OpenClaw 2026.12.15。部署时同步更新 claw.py、team.mjs 和 live.mjs。仅在本次临时工作区启用诊断，退出后移除。普通讨论保持服务器工具禁用，不读取主工作区、账号历史或频道配置。

- 使用上游 `openclaw/plugin-sdk/diagnostic-runtime` 的 `onDiagnosticEvent` 订阅队列、运行阶段和会话状态。模型端点请求与传输状态来自 Node.js 原生诊断通道。收到响应头不代表模型执行成功。
- 仅允许固定事件名和已验证的整数统计进入进度消息。原始诊断数据、请求头、工具参数与私有推理不会出现在进度中。每个远端进程最多写出 64 个进度事件，Discord 每 14 行分页。最终答复仍单独校验和发布。
- 上游 SDK 未提供事件时，只显示实际收到的阶段。禁用服务器工具时不会显示真实文件或命令执行。最终 token 用量与桥接次数只在上游提供时显示。
- 更新后等待网关输出 `Discord bridge started with team discussion.` 再发测试消息。启动补收范围有限，重发前先查「任务列表」。

## 单次点名与六人验收

在允许的父频道实际提及一个机器人。例如「@Codex 六人验收，请开发 owner/repo src/valid.mjs tests/valid.test.mjs，命名导出 valid(value)，仅对非负安全整数返回 true。四位评审分别验证零、负数、小数、隐式转换」。替换仓库名和两个相互独立的新文件路径。请事先在 GitHub 策略中要求项目 CI。

1. 负责人邀请其余五位。六人均同意同版提案后，发起人核对公开仓库、分支、文件、职责与权限，再确认开发。
2. Codex 和 Antigravity 分别实现、测试并互审。两文件验证及发布前四组用例都通过后发布 PR。仅批准公开 ESM 纯函数时启用四方附加验收。每人提供一组 JSON 标量输入与预期输出，输入必须各不相同。
3. 复用 GitHub 身份、发布检查点和文件摘要验证候选。OpenClaw 通过已有 SSH 运行环境中的 bwrap 在独立临时目录以 read 工具读取公开实现，回传随机读回凭证。服务器须提供 bwrap 和隔离运行条件。普通讨论继续禁用工具。Muse 和两个 Dot 接收文字需求，不接收文件。
4. 本机沙箱在发布前执行四组断言，并在发布后向四位评审再次收集用例，针对核验过的公开实现独立复测。全部通过后才生成合并卡。发起人核对提交和项目 CI 后另行确认。缺少用例时发送「重试发布」会重新核对同一提交并请求缺失成员。错误断言或代码需重新评估，不能通过重复点击合并绕过。
5. 运行进度只转发已识别的 Paperclip 事件类型和工具数量。分享评论未结算时继续等待，不能用于表决。外部服务未发出的内部步骤不可见。

## 会话与恢复

### 在桌面原会话中接力

在 Mac 保存工作并完全退出 Antigravity。主频道发送 `@Antigravity 本机 demo 桌面原会话 检查项目并说明测试方法`，批准开工。桥接使用原生 ACP 和桌面数据目录创建对话并绑定 UUID。等待完成后运行本串目录的 `antigravity-desktop.command`，在桌面按 Command+K 粘贴已复制的 UUID，打开原会话。GUI 续写完成后，完全退出应用，回原串续聊。每轮结束另起 ACP 进程校验最新提问和回答，校验失败时先核对原会话，不自动重做。

同一时间只支持一端写入。请勿在 Discord 运行过程中手动启动桌面应用。旧 CLI 会话与桌面存储独立，不能用新建前缀迁移旧 UUID。已有桌面会话请使用下方的本地标记绑定方式。

- 团队与单人 CLI 会话优先用 `antigravity-hub.command`。先等当前任务结束，在终端按 Command 点击私密链接，直接打开同一 UUID 的[官方 Hub](https://antigravity.google/docs/cli/hub/)。链接含本机认证片段，请勿分享或截图。完成后回到终端按 Ctrl+C 停止 Hub，再从 Discord 续聊。团队作者位于隔离目录，从 Hub 产生的改动不会直接进入候选或原工程。
- 单人项目要绑定独立桌面应用中的原会话，可启动 `antigravity-bind.command`，选择 `APP`。向同一项目的目标桌面会话发送终端给出的一次性标记，退出应用，按提示输入 UUID 并确认 `BIND`。以后在桌面应用和 Discord 之间交替使用，桌面进程运行时桥接拒绝写入该绑定。请确认桌面历史已刷新再继续。此途径依赖当前 agy 的数据目录参数，版本变化可能影响兼容性。默认桌面摘要入口和导入副本仍可使用。
- antigravity-transcript.command 在本机确认 EXPORT 后经 ACP 导出公开对话到权限 0600 的文本文件。可能含敏感内容，分享前自行检查。独立桌面应用可引用快照。单人模式的反向操作请从同一项目的 agy 交互界面执行 /resume，在 Other 中导入桌面对话，再运行 antigravity-bind.command，确认目标 UUID 并输入 BIND。仅对本讨论串后续续聊生效。副本不会随桌面历史变化自动更新。
- 正常断线沿用 Discord Gateway 恢复。进程重启时最多回看 5 分钟，首次安装从启动时算起。父频道仅补收授权人明确提及的原始普通消息。已有讨论串的控制消息另行核验。不会把文字当成审批点击，也不会重放原生命令授权。
- 在 macOS 上运行 python3 -B recovery_check.py 保存 JSON 基线。下次启动登录后运行 python3 -B recovery_check.py --baseline 基线文件。仅在开机标识变化且八项服务就绪时返回 ready_after_boot。另行实测 Discord 请求以验证端到端可用性。

### 团队任务恢复

重启后会核对仍开放的原讨论串、发起人和任务状态。符合条件时可补收「停止」、待开工计划的「调整 …」、暂停讨论的「继续」或可恢复任务的「重试发布」。补收可能因时间窗口、归档、权限或后续消息而跳过。等网关连接后先查「任务面板」和实际回执，再核实分支及 PR，按需在原串重试。

带说明的 PASS 不计为有效通过，恢复时须由原评审重新投票。明确的 FIX 仍要求更改方案后重新表决。已有完整测试记录且候选未变时，补票不会重跑命令。Muse 的旧任务过期后，只有在新指派通过原生绑定和生命周期检查时才能重新参与。

## 原生工具与复审

授权用户在父频道直接提及一位本机作者并给出唯一绑定别名时，普通工作请求走单人开工卡。手工输入「本机 项目名 任务」仍可精确选定。批准的新回合可联网并使用原生工作区工具，桥接不限制原生权限请求次数，审批超时和拒绝仍有效。原生模型账号、操作系统、网络与服务商的权限仍适用。续聊和合并仍需原有确认。

只读 PR 查询支持「审核一下 项目名 最新的 PR」及「review 项目名 PR #42」。本机 gh 读取 origin 对应的 GitHub 仓库，优先最新创建的开放 PR，无开放项时回查关闭或已合并项。核对头提交、基线、CI 与文件总数。REST 逐页读取，超过 3000 文件或补丁不完整时在临时裸仓用 Git merge-base 取差异。逐份脱敏后按 68000 字符分批，仅交给指定本机作者，Codex 最多三批并发，Antigravity 串行。每批需回传校验标记，在汇总后再次检查版本。缺批、版本变化或超时会中止。回执说明该批有响应，不证明模型发现了所有缺陷。非文本、敏感文件和脱敏行单独计数。审查阶段不执行 PR 代码，不写入 GitHub 审核或批准。

父频道内本人直接提及 Muse、Dot、Dot 2 或 OpenClaw 的普通任务，首轮可使用各自已有工具。普通串原发起人可用新消息再次单独提及一位成员，编辑、转发旧指令或仅发送继续不会继承工具授权。单独的团队规划、转述、验收及表决不继承该权限。上游运行记录可能只有进度及完成事件。核对可复查的产物，不能用工具事件数量证明文件写入或测试成功。

若独立评审因缺少证据而否决，普通「重试发布」不能替换否决。仅本公开仓库、最多四个纯新增文件、受支持的 Vitest 和 unittest 测试可以在原审批期限内由发起人发送一次「补证复审 候选前12位 完整脱敏差异」。该请求授权向已入选的 OpenClaw 提供扩展脱敏差异，最多 18000 个 UTF-16 单元，过滤或截断会标明。复用原候选和完整测试结果，在独立沙箱逐文件运行测试，仅原否决者接收对应新证据。原意见保留，全部通过后仍需另行确认合并。代码缺陷、基线变化、再次否决均须重新提案。

直接提及 OpenClaw 时，复用上游 read、write、edit、web_fetch 与一次性工作目录。cloud_command 在独立无网进程运行短命令，单条最多 12 秒，输入和输出各限 16 KiB。网络读取通过 web_fetch 完成。工作目录在回合结束时释放，不用于长期存储。旧的 Dot 或 Muse 配对若曾限定文字讨论，需要在对应原私聊更新常设授权，不能靠工单正文自行扩权。

### 审查会话的连续性

Codex 单批 PR 审查使用普通会话，回执格式重试复用同一会话。多批审查把差异分发到 app-server 的临时线程，中间合并也使用临时线程，仅最终汇总保留在客户端。临时批次彼此隔离，最终会话通过各批发现承接上下文，不含全部原始差异。需要核查具体源码时，请按当前提交重新读取。若服务端未确认临时属性，桥接会停止发送该批差异。已创建的旧线程不会自动归档。团队开发仍按作者使用各自独立的持续会话，修复和互审沿用原作者会话。

### 单站点范围测试

如果仓库原生选择器只选中一个已声明的 Astro 应用，全部变更都在对应应用目录，并且存在 npm 锁文件、check、test、build 脚本，团队范围测试会在隔离副本中运行离线冻结安装、类型检查、完整站点测试和构建，随后验证原仓库 CI 工具测试。缺缓存、缺脚本、多个应用、附加矩阵或混合服务变更均不能降级为只跑选择器测试。锁文件可以作为检查输入，此改动不扩大代码作者可分配的文件类型。

## 项目串与无人值守交付

在运行目录的私有 `team-projects.json` 中为需自动交付的 GitHub 项目单独配置。其余项目继续走开工审批。示例适用于已有 ci_select 路由的仓库。

```json
{
  "example": {
    "repo": "owner/example",
    "commands": [["team-scope", "ci_select"]],
    "autonomy": "until-merge"
  }
}
```

仅发起人白名单中的真人从已绑定频道发起。发「@Codex 本机团队 example 需求」后，两位本机作者负责实现、测试与互审，默认邀请 OpenClaw 独立复核。可用真实提及指定其他评审，明确要求全员时扩展到六人。成员须同意同一版提案。自动模式会授权项目配置中的命令，尤其注意 native 命令运行在外层沙箱之外。不要在不可信项目中预授权 native。撤销自动策略可移除该字段。删除配置前，先在串内发「停止」。

同一服务器、频道、发起人和项目目录绑定沿用一个讨论串。发「项目上下文」查看最近四次记录摘要，「继续开发 新需求」沿用项目，或在主频道重新指定同一项目。发「任务面板」「差异摘要」「测试结果」「会话接手」核对当前任务。未结束的开发及合并卡会阻止重复开工。原有历史串不删除。更换目录或身份会隔离上下文。新任务使用新的候选基线、执行记录及审批，本机作者在同一任务的各批次、互审和返修间续用原生会话。

既有 Gateway 维护循环在启动补收后从 team_discussion 恢复未完成工作。保持相同指派和候选标识。原生会话 ID 在首次发出需求前持久化。拒绝票、测试失败及可诊断的 CI 失败共享最多两次返修预算，每一版重新测试与独立复核。远程基础设施异常最多重跑一次失败作业。CI 交付只接受同一 PR 的已核验提交，失败或无法确认时保留证据并暂停。分支保护和合并前复核继续生效。发起人必须在合并卡上确认，重启不自动重放合并。私有代码留在本机，独立评审使用结构化证据。任务描述和提案会发给参与者，请勿填写密钥。

### GUI 保持打开时接力

在安装了 [App Sidecars](https://antigravity.google/docs/sidecars/) 和
[Stop hooks](https://antigravity.google/docs/hooks/) 的 Mac 使用此模式。
它仅用于已启用 owner-tools 的本人单人任务。桌面 App 自己执行命令，
遵循当前桌面权限。请勿在其他人的账户或共享主机上启用。

1. 将本目录的 desktop_sidecar.py 和 desktop_transcript.py 与桥接器一起部署。
   在 ~/.gemini/config/sidecars/pdt-mac 下创建权限 0700 的目录（即 pdt-mac 自身），
   将以下配置保存为该目录下的 sidecar.json。将 /PATH 替换为正式运行目录。

   ```json
   {"command":"/opt/homebrew/bin/python3","args":["-B","/PATH/desktop_sidecar.py"],"restart_policy":"on-failure"}
   ```

2. 在 App 的自动化页面启用 pdt-mac。将以下键合并进 ~/.gemini/config/hooks.json，
   保留其他配置。脚本路径使用 shell 引号，配置文件权限 0600。

   ```json
   {"pdt-mac-stop":{"Stop":[{"type":"command","command":"/opt/homebrew/bin/python3 -B '/PATH/desktop_transcript.py' stop","timeout":5}]}}
   ```

3. 在桌面打开目标对话，确认只关联一个与绑定项目完全一致的目录。
   在私有频道发送 `@Antigravity 本机 项目别名 具体要求`。App 开启且 Sidecar 在线时，
   首次按目录只读查询 conversation_summaries.db 并用 agentapi 复核。限未归档、已有消息的
   单目录顶层桌面对话。有多个时只置顶一个，已有绑定优先。新项目没有候选时，自动为该目录注册一个专属 Sidecar，
   用 agentapi new-conversation 发起无工具的 READY 引导，凭原生 Stop 和元数据复核后才交付业务请求。
   无需手输 UUID。App 和主 Sidecar 必须在线。已有 CLI 历史且没有 GUI 时默认续用 CLI，
   可在需求开头加「桌面原会话」创建。若启动回执丢失，按专属项目和随机标记恢复，不重复建会话。
   若需要明确选择，可发送 `@Antigravity 本机 项目别名 桌面原会话 UUID 具体要求`。
   UUID 取自 App 中的会话链接 /c/ 后面。确认此会话的历史适合用于该私有项目串。
   绑定后在原串直接提及或发送「继续 需求」。更换已有桌面绑定时须先在本机核对。
   运维也可在运行目录的私有 desktop-projects.json 用项目别名映射
   {"session":"桌面 UUID","pin":"与 projects.json 一致的目录指纹"}。
   配置绑定优先，同一串不能静默切换到另一个 UUID。
4. App 打开时仅通过私有 Unix socket 调用上游 agentapi send-message --as-user。
   以单次标记、原生 Stop、模型 ID 和可见 transcript.jsonl 增量核对答复。
   不读取 transcript_full.jsonl 内容，不修改会话数据库。官方 App 会保存自己的事件和对话历史。
   同一回合请勿两端同时发送。若回执丢失，先在 GUI 核对，避免重复执行。
   将上述 Stop 数组也配置到同组 PreInvocation、PostInvocation。PreToolUse 必须嵌套 hooks。
   示例中的 /PATH 同样要替换。与现有设置合并，保留其他钩子。
   ```json
   {"PreToolUse":[{"matcher":".*","hooks":[{"type":"command","command":"/opt/homebrew/bin/python3 -B '/PATH/desktop_transcript.py' stop","timeout":5}]}]}
   ```
   在原串发送「叫停」即可持久化取消请求。
   只拦截本轮匹配的工具和模型调用。收到原生停止且完全空闲后确认，最多等两分钟。
   项目内前台和后台 run_command 通过上游 overwrite 交给独立进程组，收到叫停即 TERM，宽限 400 ms 后 KILL。
   GUI 可能随后才空闲。已正常完成任务后保留的服务、脱离进程组的子进程、项目外目录、原生审批与未触发钩子的工具
   仍可能需在 GUI 处理。已执行的副作用不会回滚。
   App 完全退出时，既有绑定仍可用上面的 ACP 模式。无绑定的普通 CLI 历史不会被搬迁。

### Codex 和反重力共享项目上下文

在同一项目串分别 @Codex 和 @反重力即可接续工作。两端各保留自己的原生会话。每次本人直连时，
桥接器按时间顺序提供双方已经完成并投递的请求和最终答复。服务器、父频道、讨论串、发起人、
项目别名、目录指纹和本人授权范围必须一致。「项目上下文」命令仍显示最近四条摘要，供手机快速查看。

新答复全部分片投递成功后，现有 SQLite 讨论记录会保存脱敏答复快照。旧记录首次使用时，
按 Discord 回执逐页补齐，核对 Bot 身份、消息来源、页码与标记。旧消息已删除、编辑、缺页或
暂时无法核实时，该轮不参与共享，执行记录会显示未载入的轮数，下次仍可重试。
已保存的快照可离线复用，删除或编辑 Discord 消息不会自动清除本机快照。

短历史直接随请求发送。超过 32,000 字节时改用 0600 临时文件，校验线程、项目指纹、长度和摘要。
项目历史不再受 stdin 的 16 MiB 限制。完整历史保存为私有 project-context.json，每轮一行，
保留近期参考供快速阅读。按需读取其他行。大项目仍受剩余内存、磁盘、模型窗口和原生读取能力约束。

### 原生同步及锁释放后的回填

部署 native_sync.py、native_writeback.py、native_history.py 及新版 team-runtime.mjs 和相关运行文件。
在私有 owner-tools.json 增加 `"nativeSync":true` 后重启现有网关。改为 false 可停止后续刷新，
既有客户端历史和项目记录继续保留。仅对同一已授权用户、频道、项目目录及项目串中的
配对原生会话刷新。已绑定的项目问答可能被交给另一家模型，不要在共享会话放入私人信息。

- 网关约每 30 秒更新一次私有 JSONL 快照。只读可核验的绑定后手工问答，不转发内部推理、
  工具输出或绑定前聊天。Codex 桌面委派只取最终回复。两个空闲客户端都不会被主动唤醒执行模型任务。
- 反重力在下一轮原生 PreInvocation 用 injectSteps 接收最新参考文件位置。Discord 直连时仍实时读取。
- Codex 使用官方实验接口 thread/inject_items 追加模型参考。原会话有写锁时，Discord 通过
  thread/fork 临时继承上下文。符合条件的已投递答复在释放写锁后回填，每轮优先处理一条。
  明确未发送时等待至少 60 秒重试，结果不确定时避免自动重放。模型参考不保证显示为聊天气泡。
  native-sync-status.json 提供本机统计，busy 表示仍待解锁。
- 附件按项目相对路径、类型、长度和 SHA-256 交接。可用 Markdown 本地文件链接，也支持部分
  结构化本地图片及文件引用。每轮最多四份，图片每份 4 MiB，文本或源码每份 256 KiB，
  单轮历史扫描预算 32 MiB。接收端读取前应复核摘要。不会自动下载远程 URL 或云端文件。
  不解析图片中的私人信息。无法安全核验的附件可能使整轮不进入同步记录。
- 运行中的前台或后台命令可在原串叫停。支持在项目中切换子目录。已结束任务保留的服务、
  自行脱离进程组的服务及远端任务需要单独管理。

### 项目状态卡与持锁接手

在本人已绑定的本机项目串发送「项目状态」。首次创建一张卡，以后更新同一消息。
卡片复用原网关与任务记录，显示任务、Bot 连接、原生同步、附件失效和分支回填统计。
绿色仅表示网关在线且身份已验证。查看回填、刷新和重新同步只给本人交互回执。
重新同步触发现有后台轮询，不强制重放未确认操作。停止按钮绑定当前轮，旧按钮不能终止后续工作。
收到删除确认后再次发「项目状态」可重建卡。连接异常不自动重发。
状态来自最近一次观测，最后成功时间随卡片有实际变化或手动刷新更新。

同步器继续使用 nativeSync 开关。项目轮转并持久化检查点，超过 43 秒不再启动下一项目，
90 秒由网关中止整轮，超时或心跳过期在卡片上标记。每轮先尝试一条到期回填，按等待时间轮转。
busy 表示原会话或工作区忙。uncertain 需要核对，避免自动重复注入。skipped 收据记录过滤原因。
合法本地附件不可读或变更时保留通过筛查的问答以及已有首次摘要。危险路径仍拒绝。
大段历史预览保留首尾与行号。原生历史被用户主动删除时不会从旧快照还原。

Codex 持锁时，已成功投递的临时分支报告经筛查后保存到项目私有目录。
配对会话同步时刷新 pending-会话ID.jsonl 路径索引，原生模型可先读取结果，写锁释放后仍尝试原生回填。
新建的本人会话首轮附带索引位置。既有客户端可能只在新会话加载钩子，应用内委派也可能不触发钩子。
首次接手可以只提供本机索引位置。该操作不会抢占写锁或自动启动模型。
如需在原生提问时自动引用，按 [Codex Hooks](https://developers.openai.com/codex/hooks/) 在用户 hooks.json
的 hooks.UserPromptSubmit 数组追加以下条目，保留现有配置，将路径改为受信任的桥接器安装目录。
只在 /hooks 中审核这一条，停用时关闭这条钩子。

```json
{"hooks":[{"type":"command","command":"/opt/homebrew/bin/python3 -E -s -B '/PATH/codex_context_hook.py'","timeout":5}]}
```

钩子只在会话 ID、目录、项目与授权范围匹配时输出本机资料引用，不将会话正文放入开发者指令。
部署还需同步 native_attachments.py、project-card.mjs、codex_context_hook.py 和变更的运行文件，
空闲时重启网关及反重力 Sidecar。只有原生明确返回会话不存在且本机索引、会话库均确认不存在时，
才备份旧绑定并重新发现或创建。离线、歧义和手工固定的会话不会擅自改绑。
反重力命令的 shell 提前退出时仍跟踪本轮同组后台进程，完成后的服务、独立进程组和远程进程除外。

### Desktop collaboration

Keep the owner identity, guild, parent channel, local directory pin and team
profile consistent. Run `python3 -B desktop-preflight.py` from the deployed
runtime to check installed tools. Launch agents use installed tool locations
and supported project version markers without sourcing interactive shell
profiles. User-level filesystem access does not confer macOS privacy grants
or administrator privileges. Never put credentials in Discord.

* In a bound project thread, mention one local author for native tools.
  Attach up to 10 supported files (32 MiB combined, 20 MiB each, text up to
  8 MiB, subject to Discord limits). Private copies under
  `handoffs/uploads/<pin>/<message>` persist locally. Do not auto-extract ZIPs.
* Send `追加 …` during an eligible Codex turn for native steering. Use
  `排队 …` for the next turn. Changing authors or adding files requires a
  follow-up turn. Check delivery status before resending. Reply to a native
  free-text question card with `回答 …`. An active client may hold the original
  write lock. Check the status card for deferred synchronization.
* Interactive native work has a 45-minute idle budget and a six-hour wall
  limit. Team checks and remote providers have separate deadlines.
* Mention both authors for parallel analysis of a committed structure index.
  For actual changes use the team development route with isolated worktrees,
  verification and independent review. Use a single native author to inspect
  uncommitted files directly.
* Profiles using `"autonomy":"until-merge"` still require owner merge approval
  by default. Only add `"agentMerge":true` to explicitly delegated projects.
  The team route checks reviewer decisions, the candidate, CI and PR head
  before integration. This does not grant a direct chat a general merge
  capability or change GitHub protections. Remove the flag to revoke automatic
  integration. Existing administrator credentials remain powerful outside
  this workflow.

### Mobile project controls and optional local-first classification

Use `项目状态` in the existing project thread. The project card includes
private detail, change summary and test views. `撤回排队` removes the newest
undelivered queued input. `暂停合并` persists a veto against the current
autonomous team task before integration starts. This controls the bridge's
own merge path. Native author tools still run with their existing user
permissions and are not isolated by this setting.

Single-author requests keep their native path. For a project-scoped pair,
mention both authors or send `协调 只读检查登录模块`. The optional classifier
can narrow scope or request a merge hold. It cannot grant a new permission.
With no classifier, the new coordination shortcut falls back to analysis for
ordinary team work. Explicitly local-only edits route to one native author with
the original restrictions. Native execution still depends on the actual
tool permissions. Review history, delivery receipts and local model input
are separate. The classifier gets short task text, not repository snapshots.

Run `python3 -B coordinator-setup.py` in the installed Mac runtime. Settings
are private and hot-reloaded. Use a dedicated trusted wired link. The local
adapter currently assumes the Mac and peer addresses in coordinator.mjs and
coordinator-setup.py. It uses plain HTTP with no redirect. Never expose that
listener publicly. Configure its actual port and model alias. The endpoints
are GET /v1/models and POST /v1/chat/completions with strict JSON output.
The local and OpenAI credentials are distinct Keychain entries. No key is
written to the JSON file. Disabling a provider keeps its Keychain entry.

OpenAI fallback requires an explicit project allowlist and UTC monthly request
cap. Counted attempts include timeouts. This is not a monetary billing cap.
Eligible short instructions may leave the machine. Keep private projects off
the allowlist. Text filters alone cannot guarantee confidentiality. Do not
put credentials in messages. No idle probing runs. After a failure the next
request after cooldown first checks availability twice. Models do not run
tools. A classification result only applies to its own active task.

Run `python3 -B resource_snapshot.py` to sample local usage. The
`serverLogs` field covers the old server.log, open segments and archives
in the private runtime directory. Its 128 MiB allocation budget triggers
`overBudget` in snapshots and rotation receipts. It never prunes history.

On macOS, install `stream-logs` (0700) next to `rotate_logs.py`. In the
existing Bash Paperclip launcher, keep the current environment, private
absolute `base` and working directory and replace the log redirection at
the next planned start. Leave the active file untouched until then.

```bash
umask 077
/opt/homebrew/bin/python3 -B "$base/rotate_logs.py" --apply || true
if [[ -x /usr/sbin/rotatelogs && -x "$base/stream-logs" ]]; then
  exec node --import tsx src/index.ts > >("$base/stream-logs") 2>&1
fi
exec node --import tsx src/index.ts >> "$base/server.log" 2>&1
```

Node remains the main process. macOS rotatelogs appends stdout and stderr
to `server.log.<launch UUID>.<epoch>` with a 16 MiB target. Same-second
bursts may exceed it. Only previously closed, idle files are compressed
after identity checks and a decompressed digest comparison. Startup retries
the old server.log and up to four leftover segments. Check the launch log
for receipts. To roll back, restore the original append redirection on
the next start. Backfill covers recent eligible project requests and
follow-ups only. Interrupted side effects require separate verification.

## 接入 Grok Bot

使用 [Paperclip v2026.1221.0 原生 Grok Bot](https://github.com/paperclipai/paperclip/blob/v2026.1221.0/doc/grok-bot-agent.md) 的 OAuth、MCP Runner 和仅由 webhook 触发的 Routine。此上游能力仍为实验性。同一 Grok 账号下的 Bot 共享插件授权，应在独立公司配对，只向该公司派发获准共享的资料。确认 Runtime 中双向验证通过再启用 Discord。

1. 创建专用 Discord Bot，将其用户 ID 写进 `team-bots.json` 的 `grok`。在私有父频道允许查看、发消息、子区发言、读历史、嵌入链接和附件。沿用管理 Bot 的 Message Content Intent，Grok 不需要管理员权限。将独立凭据 `DISCORD_BOT_TOKEN_GROK` 和仅限该公司的 `GROK_TEAM_BOARD_TOKEN` 分开存入登录钥匙串。
2. 在 `deployment.json` 的 `dotScopes.grok` 按序填公司、Agent、项目 UUID。与 Dot 共用认证实例和 `dotResource`。在 `grok.json` 配置 `companyId`、`agentId`、`projectId`、`userId`、`resourceUrl`、`bindingId`。保留私有文件权限 0600。用 `python3 -B bridge-team.py muse-check` 验证频道与身份，之后再重启现有桥接器。
3. 在项目原串直接 @Grok 提问，或同时 @Codex 和 @Grok 讨论，明确写「无需委派」可阻止继续转交。普通咨询提供提交索引及已核验的近期讨论，不传本机原生会话、原始工具日志或附件。团队开发按需邀请 Grok 评审，原六人配置仍可使用。
4. 仅在获准分享审查材料的 `team-projects.json` 项目条目中配置 `"grokReview": true`，用真实成员提及发送「@Grok 审查 demo PR #123」。读取绑定仓库的完整文本差异，核对前后提交、增删行数、文件数及敏感信息。上限 100 文件、1700 行改动、3400 字符的完整材料。超限、二进制、缺失或敏感材料整单拒绝，可由本机作者完整审查。不得声称云端执行了本机测试。
5. 发送「停止」撤销当前运行。操作者会话委托给同机受信任的 `../dotpc/admin.mjs`（导出 `login()` 和 `call(path,method,body)`，后者返回含 `value` 的响应），只按绑定和 expectedRunId 停止。缺少操作者模块时报告远端未知。Paperclip 收回任务权限不保证 Grok 云端全部停止。若出现恢复锁，请先在 Grok 确认实际工作已停，再从 Paperclip Runtime 解除并重新验证连接。未知投递不可盲目重发。
6. 用锁文件安装依赖，保留 `patches/@discordjs__ws@2.0.4.patch`。此补丁处理 TLS 握手期间销毁连接的迟到事件。升级 SDK 后用 `node --test tests/gateway-handshake.test.mjs` 复验，再判断能否移除。

### Recovery and independent PR reviews

- For a joint review, mention Codex and Antigravity, optionally Grok, and send `审查 project-name PR #42` or `审查 PR #42` in a bound thread. The bridge pins both revisions, checks them again before announcing receipt, and never interprets receipt as merge approval. Each local reviewer uses the existing repository snapshot and batch reader. Reports disclose unavailable material. Grok receives only an approved, complete small patch. Other cloud roles have no implied repository grant.
- A 20-minute provider poll now continues on the same issue. Use `状态` or `停止` in the thread. For a paused legacy timeout use `继续跟踪` to look up the original issue. Never recreate a missing receipt as a new task. An upstream cancellation may still require operator inspection.
- Restart recovery waits for Discord REST reconciliation. A fresh READY triggers another scan. RESUMED uses Discord replay. If reconciliation stalls, check channel access before restarting workers. Deploy the rebuilt discord-client.js together with gap.mjs and the new runtime modules. Keep the existing database, project files and Keychain records.

### Wired project assistance

Use the existing coordinator configuration and the existing Discord thread.
No new daemon, vector database, model files, inbound ports or recurring jobs
are needed. The wired model must support llama.cpp chat completions, structured
output for routing, and image_url data URIs for visual hints.

* Send `协调 讨论后端解析测试` for automatic selection. Simple read-only
  questions can use one local author. Explicit pairs and independent reviews
  retain both. For coordinated development the selected chair plans with
  both authors and the existing reviewer policy. Model output cannot add
  permissions or expand the roster.
* Send `协调 审查 PR 42` to preflight a pinned PR and request two independent
  native reviews. The preview covers a complete bounded snapshot (up to
  100 files and 33,000 UTF-16 units, up to three calls). Large snapshots
  defer to the existing full batch reviews. Redacted and non-text content
  is counted. A digest identifies the snapshot. No advisory vote is counted.
* Failed checks on the pinned head can receive an explanation of filtered
  evidence from the first 100 check runs and up to two job summaries.
  A failed GitHub revision read can be retried once per stage. The existing
  author, CI and suite budgets still govern repairs. Unknown publication
  outcomes are never replayed by the adviser.
* Attach a PNG, JPEG or WebP to a native owner request. Up to two distinct
  images of at most 4 MiB each are verified and interpreted sequentially.
  Native tools receive verified originals even on model failure. Do not send
  screenshots containing credentials. Use `仅本机` to skip wired hints and
  summaries. This does not change native client network settings.
* `项目上下文` displays a rolling note for a verified owner. A completed
  eligible turn updates one SQLite row per project binding, owner and thread
  (600 UTF-16 units, last 256 scopes). This is best effort. Busy or offline
  inference skips enrichment. Previous receipts and native history remain.
  Disable wired calls via `python3 -B coordinator-setup.py disable-windows`.
  This preserves existing data. After stopping the bridge, a private backup
  of discord.sqlite can be used to restore notes before deleting them.

Only eligible short routing requests can fall back to OpenAI. The coordinator
does not forward images, history, code or failure evidence to that fallback.
User-selected native clients and reviewers retain their own provider settings.

### 项目上下文、断点和交付核对

- 在绑定项目串内直接回复旧消息，桥接器按用户、服务器、频道、原串、项目绑定与已交付回执核对来源。普通讨论不会覆盖项目绑定。引用内容只作历史资料。一般助手的桌面权限不随项目引用传递。
- 「项目状态」查看执行者、已交付内容、最近进展和可用操作。Windows 本地摘要沿用现有优先级队列，在最多 32 个待处理范围内合并同一绑定的排队更新，仅保存任务引用。摘要可能跳过，原交付记录仍在。停止后先检查原生客户端和远程回执，已发出的外部动作不保证回滚。
- 远端仍运行时继续查原工单。远端结束且缺少可交付回复，在同步宽限后释放讨论串。使用「继续跟踪」核实原单。反重力回执截断时直接核对原会话。Codex 同轮插话按顺序合并。
- Qwen4 接续写任务时按工具操作参数摘要排除已执行动作，不能识别所有等价命令。旧断点缺少执行凭证时先核对实际结果。明确要求「禁止覆盖」启用独占创建，该轮不提供 shell 和编辑。项目审查可分别指定「已暂存」「未暂存」，以 HEAD 为基准的净差异不含未跟踪内容。
- 出站核对按 Discord 游标向前最多查 10 页，每页 100 条。查询不完整时保留未知投递状态，人工核对后再决定是否重发。

### 降低历史讨论轮询开销

在 `paperclip-team.example.json` 的 `reliability` 内可设置 `"idleDiscussionRescan": true`。省略或设为 false 保持原频率。仅影响 Paperclip 的传统讨论同步。绑定和最近评论都超过一小时、没有待派发、待投递、待审批或未处理输入，且根任务在最近 30 秒内已执行过尾页复查时，空闲串可以等到下一次复查。示例 5 秒一轮、6 轮一次复查，空闲期从 Paperclip 新写入的评论可能约 30 秒后才同步。启动、直接同步、强制复查、入站和出站队列、Discord 实时消息及本机执行保持原有流程。复查仍需重新校验当前权限。

远端成员在项目串内已交付的单独讨论可供本机接手。只读取通过 Discord 真实身份与消息标记核验的公开答复，最近两次单独讨论与团队工作各自保留窗口，不把这部分历史写入另一位云端成员的项目简报。
