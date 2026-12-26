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

确认后直接写入已有目录，保留未提交改动。无 GitHub 自动推送步骤。停止不会撤销已完成的文件操作。每个项目同一时间只允许一个桥接写入进程，无法锁定其他客户端，请避免同时修改同一文件。异常中断不会重放写操作。Codex 使用 workspace-write 和禁止自动提权的策略。反重力使用 sandbox 与 accept-edits，通过「运行」加行内代码标明测试命令，按上游前缀规则临时授权，未授权命令可能暂停。仅支持列入 agy_native.py 的测试命令族。确认工作范围后才允许使用原生工具。模型的最终答复会发回私有频道，请勿请求输出敏感内容。

完成后在运行目录的 handoffs/<讨论串 ID>/ 双击 desktop 或 resume 启动器。Codex 桌面入口使用原线程深链，CLI 入口按 UUID 继续。反重力桌面和 CLI 存储独立，desktop 会复制交接提示并打开应用，需在同一项目中手动粘贴。需要原始对话上下文时请用 resume。这里没有向桌面端写入会话数据库。
