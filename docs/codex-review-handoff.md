# Paperclip Discord Team 第五轮独立审查交接

基线 `d133e691c6b0ed3e6d40e7e5441c7bce2ba1b09a`，分支 `feat/upstream-first-multi-bot-team`。候选身份通过交付包的 `candidate.txt` 和 Git 提交确定，运行 `git rev-parse HEAD` 核对。上一轮结论是要求修改。第五轮由 Codex 接手实现，独立终审仍待另一位审查者完成。

## 复核清单

1. 将基线导出至隔离目录并加入交付的六份 r4 测试。应有 102/111 通过。候选版本应保留 13 份历次独立测试的原始字节，清单为 `tests/independent.sha256`。
2. 对照 [验收报告](acceptance-report.md) 逐项检查 R4-01 至 R4-06。人工审批要同时检查真实 HTTP 证据缺失，以及发卡后证据发生变化的路径。检查真实调用端是否使用 PaperclipHttpClient。
3. 检查旧库迁移是否保留 active 关联。确认收到重复 interaction 后无法改写原任务身份，检查父任务迁移、子任务改挂、发送重试、旧卡点击与旧 Gateway 会话迟到事件。
4. 在隔离且已装依赖的固定标签上运行上游测试，核对 [兼容性说明](compatibility.md) 第 3.2 节。原生服务返回扁平已指派 todo 时，未查到运行记录不能直接补一次显式唤醒。
5. 未联网使用 Discord、Runner、Muse 或真实可写项目。下一位审查者必须区分离线结果和真实验证。本轮未引入 Dot，也未重启历史服务。

## 复跑

在独立候选副本中执行，避免覆盖正在使用的构建目录。

```sh
pnpm install --offline --frozen-lockfile
shasum -a 256 -c tests/independent.sha256
pnpm typecheck
pnpm build
test -f dist/cli.js && test ! -d dist/tests
pnpm exec vitest run $(awk '{print $2}' tests/independent.sha256)
pnpm exec vitest run tests/r5-*.test.ts
pnpm test
bash -n scripts/verify-upstream-baseline.sh
plutil -lint configs/launchd/*.plist.example
node scripts/verify-pinned-routes.mjs "$PAPERCLIP_UPSTREAM_DIR"
```

上游目录须为干净的 `f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7` 工作树，依赖已就绪。自检用空环境和一次性虚构值分别执行，禁止传入真实 Token。未在本轮重跑历史 283 项上游基线。

## 第五轮独立审查结论（待填）

- 审查者与日期
- 候选提交与测试证据
- 剩余问题及复现记录
- 结论
