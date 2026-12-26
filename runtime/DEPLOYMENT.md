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
| `team-bots.json` | 可选外部 Bot 用户 ID 映射，键为 `claw`、`dot` 和可选的 `dot2` |
| `trial.json` | Muse 配对元数据，含 `companyId`、`agentId`、`projectId`、`userId`、`publicBaseUrl` |
| `../dotpc/dot.json` 与 `dot2.json` | 两个 Dot 分别配对，元数据为 `companyId`、`agentId`、`projectId`、`userId`、`resourceUrl`。与 `deployment.json` 的独立作用域及服务地址逐项核对 |
| `github-policy.json` | 使用仓库开发功能前按同名示例限定作用域 |

本地 Paperclip、隔离 Muse 和隔离 Dot 分别使用回环端口 43121、43122 和 43125。启动脚本也检查 Muse 网关的 43124 就绪接口。外部账号使用上游原生配对，独立钥匙串账号分别为 `MUSE_TRIAL_BOARD_TOKEN`、`DOT_TEAM_BOARD_TOKEN` 和 `DOT2_TEAM_BOARD_TOKEN`。不要将临时配对票据写入这些文件。

OpenClaw 通过预先验证过主机密钥的 SSH 别名访问现有远端。远端须已具备非交互式运行受信任命令的权限及 OpenClaw CLI。配置中的 `clawProvider` 和 `clawEnvName` 对应远端默认模型供应商及密钥环境变量名称。部署脚本不会创建账号、配置 sudo 或更新 SSH 信任。

## 检查与启动

`python3 -B -m unittest test_deployment` 只使用离线测试数据。安装到目标目录后运行 `python3 -B bridge-team.py muse-check` 会读取钥匙串并向真实服务核对身份和配对状态，不创建 Gateway。这个检查不能替代 Dot、OpenClaw 的实际回复测试。

确保已有 Gateway 停止且状态库已备份后，通过现有服务管理器启动 `start-bridge`，保持同一组 Bot 只有一个 Gateway。不要再并行运行单独的 CLI 入口。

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

在 handoffs/<讨论串 ID>/ 双击启动器。Codex desktop 使用原线程深链，resume 使用 CLI。反重力 resume 按 UUID 恢复原会话。desktop 通过 ACP 回放原会话的工具记录，复制项目交接摘要到剪贴板，打开桌面应用，需手动粘贴并确认。不会写入桌面数据库。

[反重力官方 Hub](https://antigravity.google/docs/cli/hub/) 可用本机浏览器查看 CLI 工作区，历史与桌面应用分开。hub 启动器只供本人按需运行。请勿分享带认证片段的本地链接。Hub 按上游规则信任打开的项目，不继承桥接进程的沙箱和审批。只打开可信工作区。结束后按 Ctrl+C。另见[官方会话导入文档](https://antigravity.google/docs/search/)。

## OpenClaw 实时进度

沿用经主机密钥校验的 SSH 和隔离的 `openclaw agent exec --json`。已验证 OpenClaw 2026.12.15。部署时同步更新 claw.py、team.mjs 和 live.mjs。仅在本次临时工作区启用诊断，退出后移除。普通讨论保持服务器工具禁用，不读取主工作区、账号历史或频道配置。

- 使用上游 `openclaw/plugin-sdk/diagnostic-runtime` 的 `onDiagnosticEvent` 订阅队列、运行阶段和会话状态。模型端点请求与传输状态来自 Node.js 原生诊断通道。收到响应头不代表模型执行成功。
- 仅允许固定事件名和已验证的整数统计进入进度消息。原始诊断数据、请求头、工具参数与私有推理不会出现在进度中。每个远端进程最多写出 64 个进度事件，Discord 每 14 行分页。最终答复仍单独校验和发布。
- 上游 SDK 未提供事件时，只显示实际收到的阶段。禁用服务器工具时不会显示真实文件或命令执行。最终 token 用量与桥接次数只在上游提供时显示。
- 更新后等待网关输出 `Discord bridge started with team discussion.` 再发测试消息。启动期间没有形成讨论串的普通频道消息不会自动补发，重发前检查 SQLite 是否已有任务。

## 单次点名与六人验收

在允许的父频道实际提及一个机器人。例如「@Codex 六人验收，请开发 owner/repo src/valid.mjs tests/valid.test.mjs，命名导出 valid(value)，仅对非负安全整数返回 true。四位评审分别验证零、负数、小数、隐式转换」。替换仓库名和两个相互独立的新文件路径。请事先在 GitHub 策略中要求项目 CI。

1. 负责人邀请其余五位。六人均同意同版提案后，发起人核对公开仓库、分支、文件、职责与权限，再确认开发。
2. Codex 和 Antigravity 分别实现、测试并互审。两文件验证及发布前四组用例都通过后发布 PR。仅批准公开 ESM 纯函数时启用四方附加验收。每人提供一组 JSON 标量输入与预期输出，输入必须各不相同。
3. 复用 GitHub 身份、发布检查点和文件摘要验证候选。OpenClaw 通过已有 SSH 运行环境中的 bwrap 在独立临时目录以 read 工具读取公开实现，回传随机读回凭证。服务器须提供 bwrap 和隔离运行条件。普通讨论继续禁用工具。Muse 和两个 Dot 接收文字需求，不接收文件。
4. 本机沙箱在发布前执行四组断言，并在发布后向四位评审再次收集用例，针对核验过的公开实现独立复测。全部通过后才生成合并卡。发起人核对提交和项目 CI 后另行确认。缺少用例时发送「重试发布」会重新核对同一提交并请求缺失成员。错误断言或代码需重新评估，不能通过重复点击合并绕过。
5. 运行进度只转发已识别的 Paperclip 事件类型和工具数量。分享评论未结算时继续等待，不能用于表决。外部服务未发出的内部步骤不可见。

## 会话与恢复

- 优先用 antigravity-hub.command 打开同一 CLI 项目，按首条消息标题选择历史。切换前等当前回合结束。若列表中找不到，先用 antigravity-resume.command 进入原会话，再退出并重开 Hub。检查 CLI 提示的信任目录。
- antigravity-transcript.command 在本机确认 EXPORT 后经 ACP 导出公开对话到权限 0600 的文本文件。可能含敏感内容，分享前自行检查。独立桌面应用可引用快照。反向操作请从同一项目的 agy 交互界面执行 /resume，在 Other 中导入桌面对话，再运行 antigravity-bind.command，确认目标 UUID 并输入 BIND。仅对本讨论串后续续聊生效。副本不会随桌面历史变化自动更新。
- 正常断线沿用 Discord Gateway 恢复。进程重启时只检查已配置父频道最近 100 条消息，最多回看 5 分钟，首次安装从启动时算起。仅补收授权人明确提及的原始普通消息。编辑、回复、附件、审批、续聊以及串内留言均不重放。
- 在 macOS 上运行 python3 -B recovery_check.py 保存 JSON 基线。下次启动登录后运行 python3 -B recovery_check.py --baseline 基线文件。仅在开机标识变化且八项服务就绪时返回 ready_after_boot。另行实测 Discord 请求以验证端到端可用性。
