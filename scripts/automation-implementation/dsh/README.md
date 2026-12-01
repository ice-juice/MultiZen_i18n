# DSH 接入能力核查

状态：**user_skipped**。用户明确选择跳过真实 DSH 主模型配置和验收。没有读取原有 DSH 密钥或聊天，没有修改原有配置，也没有发起主模型请求。

## 已验证范围

[安装核查证据](installation-evidence.json)记录本机已安装的 DSH Desktop `0.2.2-rc.1`，构建 `c59d10aff167ad7eefead4b3a9082fb57c8fbfe8`，以及安装包 SHA-256。证据来自已安装程序资源中的文档与代码，不依赖网站当前版本。

实际运行了随 Desktop 安装的正式 CLI，以下命令均退出 0：

- `--version`、`--help`。
- 在新的 `DSH_HOME` 和空工作目录中，`--profile multizen-validation --from-default-profile headless --help`。
- 对上述独立配置叠加 MCP 测试配置，执行 `--dump-config`。确认配置包含 Streamable HTTP、测试服务名和 Authorization 请求头。这里只组合配置，没有启动 MCP 连接或模型。

可重复核查脚本为 [inspect-installation.mjs](inspect-installation.mjs)。在项目根目录使用 Node 22+ 执行，并显式传入本机安装目录：

```powershell
node scripts/automation-implementation/dsh/inspect-installation.mjs --installation '<DSH 安装目录>'
```

脚本只读安装资源，在系统临时目录创建自己的测试目录；清除继承的凭据变量并关闭 DSH 遥测。它不会删除或修改原用户目录，不会发送模型请求。仅打印帮助和组合结果摘要，不输出完整配置。

## 已确认的接入方式

正式启动入口为 `<DSH 安装目录>/resources/runtime/cli/bin/dsh.cmd`，内部使用 Electron Node 模式加载随安装携带的 CLI。CLI 支持 `DSH_HOME`、`--profile`、`--patch`。`headless` 支持 `--json`，输出 `session`、`tool_call`、`tool_result`、`final` 等事件，可用于后续统计实际调用轮次。

新测试目录应同时隔离 Harness home 与工作目录。官方 headless 配置不会读取 GUI 保存的凭据，但仍按进程环境、工作目录 `.env`、测试 Harness home `.env` 的顺序寻找认证信息；因此只改变配置名称不足以完成隔离。

[MCP 配置示例](mcp-isolated.example.yml)使用 DSH 原生 `@deepseek-ai/dsh-mcp-client`：

| 输入 | 要求 |
| --- | --- |
| `MULTIZEN_TEST_MCP_URL` | 隔离候选 MultiZen 的 `http://127.0.0.1:<测试端口>/mcp` |
| `MULTIZEN_TEST_MCP_TOKEN` | 仅在测试进程环境中传入测试实例的 token；请求头为 `Authorization: Bearer <token>` |
| 服务命名 | `multizen_validation`；DSH 工具名形如 `mcp__multizen_validation__browser_snapshot` |

不需要额外 stdio 桥接。示例配置没有启用 Jev，也没有携带模型密钥。MultiZen 的环境开关和凭据仍由 MultiZen 自己管理。

## 未测和用户跳过项

| 验收项 | 状态 |
| --- | --- |
| 正式 CLI 帮助、版本、隔离配置组合 | passed |
| DSH 主模型收到 `needs_host` 后自行转普通工具 | user_skipped |
| DSH 主模型收到 `outcome_unknown` 后观察、核查且不重放 | user_skipped |
| DSH 实际主模型轮次、工具轮次、完整任务时间 | user_skipped |
| 依赖真实 DSH 的 A/B/C 端到端提速对比 | user_skipped |
| 第二个 Desktop GUI 实例的完整数据隔离 | not_verified |

Desktop 主入口中，Electron `userData` 与 `DSH_HOME` 独立；未确认产品提供单独的 Desktop userData 配置。因此不能声称只设置 `DSH_HOME` 就能安全启动第二个完整 Desktop 实例。CLI headless 的核查也不能替代 Desktop GUI 验收。

[MCP 集成测试](../../../apps/desktop/tests/automation-mcp.test.ts)验证的是真实 MCP SDK Server、HTTP transport、AutomationService/Journal 与受控页面和模型端口之间的契约。它证明本地工具和任务服务的行为，不能证明 DSH 模型会理解并正确选择工具，也不能证明实际端到端提速。
