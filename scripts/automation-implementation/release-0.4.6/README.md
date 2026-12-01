# MultiZen 0.4.6

本版加入单次自动化报告和固定环境编号。发布范围为提交并合入主分支、推送代码、生成 Windows x64 安装包；不自动执行安装程序或创建 GitHub Release。

## 功能变化

- `automation_get_report` 按任务、操作、job 或固定报告 ID 查询耗时、分析、决策、执行记录和用量；支持列表定位、分页时间线和显式任务关联。桌面查询接口与 MCP 使用同一数据源。
- 记录真实模型请求、结构化决策和浏览器执行；阶段时长不重复相加。缺失、过期、重启中断和未知结果明确区分，查询不会调用模型、续租或重放动作。
- 每个环境获得稳定的本机递增编号，卡片、列表和编辑页可见。重命名或排序不变，删除后不复用；旧环境启动新版时补号，导入时重新分配本机编号。
- MCP 可以用 `profile_number` 定位环境，继续兼容 `profile_id`。编号与 UUID 或页面作用域冲突时拒绝执行；作用域和元素引用校验保持有效。

操作说明：[自动化报告](../../automation-reports/README.md)、[环境编号](../../profile-numbers/README.md)。

## 验证范围

本次功能候选的 324 项自动化测试全部通过，包括真实 Chromium、本地 MCP、SQLite 持久化、报告分页/重启、环境编号迁移与冲突隔离。desktop、mcp-server、profile-manager 类型检查、3 种语言／800 个翻译键检查及生产构建通过。

真实模型传输路径使用合成响应验证；本次没有调用付费 Jev、重新验证 DSH 主模型或新增 Camoufox 实测。浏览器可能在动作已发生后返回 unknown，验收通过独立页面事实、单次提交计数和显式核查继续，报告保留原始 unknown。

Windows 安装包由主分支源码在独立暂存目录构建。完成后的文件名、SHA-256、包体验证及原生 SQLite 检查见 [build-verification.json](build-verification.json) 和 [installer-verification.json](installer-verification.json)。安装程序的实际安装与卸载不属于本次验包检查。

本地 `master` 使用 SHA-1，远端 `main` 使用 SHA-256。发布时转换提交历史并逐文件核对路径、模式和内容，再合入远端主分支；不强制推送。最终引用和产物的对应关系记录在交付目录的发布回执中。
