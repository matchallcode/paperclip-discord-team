# 上游复用清单

基线为 [Paperclip v2026.1221.0](https://github.com/paperclipai/paperclip/releases/tag/v2026.1221.0)。以下是文档与源码检查结果，所有真实联调均未测。升级时记录实际 tag 和 SHA，更新本表。内部模块仅作阅读和上游改进定位，勿直接依赖私有导入路径。

| 需求 | 先用什么 | 需要验证的边界 |
| --- | --- | --- |
| 进群、提及、开串、继续任务 | [官方 Discord 连接器](https://docs.paperclip.ing/connectors/discord/)及[线程与消息模块](https://github.com/paperclipai/paperclip/tree/v2026.1221.0/server/src/services/chat-channels/discord) | 一连接绑定一个回答 Agent，逐个添加独立应用。检查同服务器多连接、双提及、串内旁听是否重复建单 |
| 管理命令 | [上游命令解析](https://github.com/paperclipai/paperclip/blob/v2026.1221.0/server/src/services/chat-discord-native-commands.ts) 已列 new、status、close | 检查注册、作用域和真实含义。close 不得替代人工验收。不要先注册同义命令 |
| 网关、表单和发布 | [上游 Discord 集成测试](https://github.com/paperclipai/paperclip/tree/v2026.1221.0/server/src/__tests__/chat-channels) | 优先运行现有用例。检查多身份下的租约、线程授权、发布回执与恢复 |
| 任务、评论、补发 | [Issues API](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/api/issues.md#comments)及[插件 SDK](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/plugins/sdk.md) | 实测作者身份、可见范围、父子映射、断线及终态补发。事件只作提示，缺口才用公开 API 对账 |
| 审查、返工、审批 | [Execution Policy](https://github.com/paperclipai/paperclip-docs/blob/main/docs/guides/power/execution-policy.md) | 建单后回读策略。确认异议触发转审、人工身份可核实，禁止重复实现状态机 |
| Codex、Antigravity、Muse | [Runner](https://github.com/paperclipai/paperclip-docs/blob/main/docs/reference/adapters/paperclip-runner.md)和[外部助手](https://github.com/paperclipai/paperclip-docs/blob/main/docs/experimental/external-agents.md) | 复用登录及调度。Muse 实验性，未通过真实后台回复时禁用 |
| 多阶段任务的最终回复 | [社区报告 #25170](https://github.com/paperclipai/paperclip/issues/25170) | 旧版个案，先找关联修复和发布版本，再复现。不能据此直接替换连接器 |

## 每个缺口留一条记录

实际版本与日期 → 验收编号 → 上游配置与已有测试 → 社区插件、Issue、PR 及合并状态 → 可复现差异 → 最小补丁及测试 → 上游覆盖后删除条件。无差异则只交付配置和验证结果。

优先采用受维护且许可兼容的正式版本。引入社区代码前核对来源、许可证、依赖、权限、数据流和维护情况，锁定版本或提交，保留署名和许可证。未合并 PR 仅作候选。通用修复可准备独立上游补丁，未经授权不向第三方发消息或提 PR。升级后先禁用对应扩展，重跑同一测试，通过再移除冗余实现。

## 社区候选，尚未安装

- [michaltakac/paperclip-discord-connector](https://github.com/michaltakac/paperclip-discord-connector) 可评估 Discord 用户到 Paperclip 用户的配对与评论归属。仅在官方身份映射不足时验证撤权、凭据存储和多用户隔离。
- [capt-marbles/paperclip-discord-bot](https://github.com/capt-marbles/paperclip-discord-bot) 可参考命令与审批交互。先确认具体版本的许可范围，当前不复制代码。

两者都不能直接作为四 Bot 同串验收通过的证据。不要同时启用多个收件服务。
