# 单次自动化报告查询

在现有 MultiZen MCP 中提供 `automation_get_report`，并提供任务定位、时间线分页与显式任务关联。报告来自本机实际执行记录；查询不打开页面、不调用 Jev、不续租浏览器任务，也不会解除未知动作阻挡。

## 调用方式

浏览器操作返回轻量 `report_ref`，其中的 `tool` 和 `arguments` 可直接用于下一次 MCP 调用。例如调用 `automation_get_report`：

```json
{
  "operation_id": "<工具返回的operation_id>",
  "include": ["summary", "timings", "analysis", "decisions", "actions", "usage"],
  "detail_limit": 50
}
```

目标 `task_id`、`operation_id`、`job_id`、`report_id` 必须且只能提供一个。`job_id` 兼容现有浏览器工具给操作返回的历史命名；按 ID 精确解析，绝不根据环境最近活动猜测任务。可选 `profile_id` 必须与记录归属一致。

默认返回 summary、timings、analysis、decisions。可追加 actions、feedback、usage；summary 始终返回。每类明细默认 50 条、最多 200 条，并受整体响应字节上限约束。总数和统计覆盖完整记录，不仅是当前页。

不知道 ID 时，调用 `automation_list_tasks`：

```json
{
  "profile_id": "<环境ID>",
  "from": "2026-12-02T00:00:00+08:00",
  "to": "2026-12-03T00:00:00+08:00",
  "limit": 50
}
```

可选按 state 和 mode（standard / jev / mixed）过滤；缺省时间窗为最近 24 小时。返回候选和 report_ref，客户端负责选择用户所指的一次任务。

## 多次工具调用属于同一任务

1. 调用 `automation_task`，传入 `action: "begin"`、profile_id 和稳定 request_id，取得 task_id。
2. 在该环境的 snapshot/action/batch/run 中传 `task_context: {"task_id":"..."}`。受支持的旧版导航/操作工具也接受此上下文，初始页面导航可纳入同一任务。
3. 调用 `automation_task` 的 finish，使用另一个稳定 request_id 和同一 task_id。声明结果与独立验证分别记录；可提供 `client_timing: {"duration_ms":1234,"scope":"client_end_to_end"}`，它始终标注客户端报告来源。
4. 用 task_id 查询报告，包含关联的操作、决策和普通接管。没有显式上下文时，报告只声明实际可观测的单条操作范围。

生命周期 request_id 幂等；请求丢失时复用原 ID。abort 仅结束统计上下文，不取消已派发动作。运行中可查询部分报告；正常的 `browser_job_status` 心跳仍由执行客户端负责，查报告不能替代它。

## 返回内容与计时边界

- summary：环境、状态、实际模式、关联操作、业务验证及完整性。
- timings：单调时钟任务/操作时长、观察、模型决策、每次 HTTP 请求、浏览器执行、验证、页面导航等阶段。
- analysis：确定性规则生成的耗时排序、请求异常、未知动作及证据引用。没有配对基线就不报告加速率。
- decisions：真实结构化选择、动作/ref/快照和规则版本；接口确实提供时保留概率及候选索引。没有虚构思考过程或推断旧决策。
- actions：实际派发/结算、原始 unknown 状态与后续核查。
- usage：每次尝试的真实用量；未知 token 和费用为 null，不是免费。
- feedback：已记录的外部评价及核验状态；尚未采集时明确显示 not_captured。本改动不提供外部反馈写入工具。

页面加载是浏览器 Performance Navigation Timing。load、DOMContentLoaded、response 分别记录；尚未观测到 load 时不等待长尾资源，也不用 DCL 冒充 load。普通动作不重复采集旧文档，页面时间轴与宿主时间轴分别保留。阶段存在包含或并发关系，**不能把阶段耗时直接相加**。

模型 HTTP 时长包括传输、程序代理和响应处理，不是纯服务端推理。请求模型和实际响应模型分开，失败/重试也有记录。完整用户侧任务时间只有客户端补充才可用；宿主自动计时明确为 operation 或 mcp_task_window。

任务中的条件检查失败后可能继续执行，最终独立验证结果与过程记录分别展示。任务报告中的最终断言只证明其实际检查的条件，不证明任意自然语言目标已经全面完成。

## 固定报告和分页

按 task/operation/job 查询得到当前数据快照；按返回的 report_id 回查固定版本。晚到的核查或任务后续操作生成新的版本，旧报告不随之改变。

大结果直接使用返回的 continuation.tool 与 continuation.arguments 调用 `automation_trace`，固定 snapshot_id 后再分页，避免遗漏或重复。支持 event_types 和 decision_id 定位。响应同时提供 structuredContent 和等价 text JSON，兼容不同 MCP 客户端。

历史详情可能过期。默认保留每个任务/操作最近 8 个完整快照、全局最多 512 个完整快照，较老版本保留报告摘要并标记详情 expired；任务列表快照最多 64 个。相同数据复用报告版本。元数据事件上限 100,000 条，触及上限明确标记统计不完整，不清理未知动作账本或影响普通执行。明细限制可在维护策略中调整，不能依赖无限保留。

0.4.5 的旧动作账本只回填真实已保存字段；缺失阶段和决策显示 not_captured。普通模式无决策是 not_applicable，与“丢失/过期/未采集”不同。

## 桌面查询接口

同一服务通过受现有主窗口 IPC 边界保护的接口暴露：

- `window.multizen.automation.getReport(input)` → `automation:reports:get`
- `window.multizen.automation.listTasks(input)` → `automation:reports:list`
- `window.multizen.automation.trace(input)` → `automation:reports:trace`

MCP 和 IPC 使用相同 schema 与报告库，输入包含目标/过滤字段，不接受任意 SQL 或文件路径。本次交付查询接口，没有实现完整的决策历史页面。

当前 MCP 使用安装级共享 Bearer token；profile_id 是归属校验，不是独立客户端身份或新权限系统。已删除/已停止环境的历史仍可查询，创建逻辑任务则必须指向现有环境。

## 数据与失败处理

新增 `automation-reports.db` 与原写操作账本分离，保存结构化白名单元数据。任务正文、输入值、密码、Cookie、认证头、整页 DOM 和原始模型响应不自动落盘。默认详情只包含安全结构化摘要。

统计库故障不会把已完成动作变成失败重试，查询会显示不可用/不完整。未结算任务或请求跨进程恢复为中断/未知，查询不会恢复执行。模型开关、密钥和程序代理配置保持原有行为。

## 验证入口

在 `apps/desktop` 下，以与测试 SQLite ABI 匹配的 Node 运行：

```powershell
node node_modules/vitest/vitest.mjs run --config vitest.automation.config.ts --maxWorkers=2
```

如果当前 native binding 为 Electron 准备，可以将 `MULTIZEN_TEST_SQLITE_MODULE` 指向独立、版本匹配的 Node 测试模块；测试配置只替换解析，不重新编译或覆盖桌面 binding。

真实浏览器报告验收由 `MULTIZEN_REPORT_BROWSER_EXECUTABLE` 指定合法 Chromium 可执行文件，再运行 `tests/automation-report-browser.test.ts`。它使用独立临时浏览器上下文、本地 HTTP 页面和真实 MCP 调用，结束时关闭自建资源。没有真实 Jev 请求；模型路径通过真实传输层与受控合成响应验证。

专项测试覆盖协议、持久化、任务关联、固定快照、重启、只读租约边界、未知动作、用量缺失、遥测异常、隐私和桌面 preload 查询桥。通过这些检查不代表已测真实 DSH 主模型端到端收益、供应商线上延迟或所有网站。

本候选验收：74 项新增测试及 238 项既有自动化回归，合计 312/312 通过；desktop、browser-automation、mcp-server 类型检查和桌面生产构建通过。真实 Chromium 验收同时覆盖正常应答与动作完成后应答丢失：独立核查页面事实、提交恰好一次并显式 reconcile，报告保留原始 unknown，不重放动作。没有新增 Camoufox、真实 DSH 或线上 Jev 验收，也没有打包、安装或发布新版本。可核查摘要见 [acceptance.json](acceptance.json)。
