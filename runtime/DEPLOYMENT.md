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
