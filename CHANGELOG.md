# 更新记录

## 0.5.0

- 新增 MCP stdio 服务 `dist/mcp-server.js`（bin `pi-terminal-worker-mcp`），让 Claude Code 等 MCP 客户端担任主控，派发并监督 Worker Pi。提供与 Pi 版相同的 7 个 `worker_*` 工具（含 `team` / `teamRole`），调用前校验参数；默认用 `worker_wait` 等待，`PI_TERMINAL_WORKER_MCP_CHANNEL=1` 时可推送 Claude Code channel 通知（研究预览）。
- controller / multi-worker 不再在运行时导入 typebox，工具 schema 改用内置的兼容构造器，序列化结果和 Pi 内的参数转换行为不变。
- 修复非强制关闭 Worker 等待退出确认超时后，终端已关闭但状态仍停在 `closing`、名额未释放的问题；关闭结果明确提示进程退出未确认。
- 修复 herdr 将 `-bash`、`-zsh` 等登录 shell 误判为不支持的 shell 的问题。
