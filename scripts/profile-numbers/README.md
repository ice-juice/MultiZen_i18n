# 环境编号与 MCP 定位

每个环境拥有本机安装范围内唯一的正整数编号。数据库内部继续使用 UUID；编号用于界面识别和 MCP 选择，不是列表位置或环境名称。

## 分配规则

- 新环境自动递增分配编号，不能手工覆盖或修改。
- 旧环境首次启动新版时按创建时间、UUID 稳定补号，不改变原来的配置、指纹、目录和时间戳。
- 重命名、排序、启动、关闭和程序重启不会改变编号。
- 删除环境后保留编号登记，编号不分配给另一个环境。
- 复制或导入环境按目标安装重新分配编号，忽略归档里的旧编号。跨设备或跨安装不能将编号当成全局 ID。
- SQLite 事务负责分配和插入，唯一索引防止当前环境编号冲突。

卡片、列表和编辑页显示 `#编号`；命令面板中输入 `#12` 可以精确查找编号 12。旧 UUID 可在编号提示中查看，原有 UUID API 保持可用。

## MCP 使用

`list_profiles` 和 `create_profile` 返回 `profile_number`。例如启动编号 12 的环境：

```json
{
  "profile_number": 12
}
```

将该参数传给 `launch_profile`。导航时调用 `navigate`：

```json
{
  "profile_number": 12,
  "url": "https://example.com"
}
```

`browser_snapshot` 同样可传 `profile_number`，获得真实 `page_scope` 和元素 ref 后，再调用 `browser_action / browser_batch / browser_run`。这些工具仍要求真实页面作用域；可附带编号做一致性校验，不能只凭编号制造 page_scope、复活过期 ref 或自动切换标签页。

按编号关联任务、查询报告示例：

```json
{
  "action": "begin",
  "profile_number": 12,
  "request_id": "task-start-unique-id"
}
```

此参数用于 `automation_task`；后续浏览器调用继续传返回的 task_context。查询 `automation_get_report` 时可用：

```json
{
  "task_id": "<实际任务ID>",
  "profile_number": 12
}
```

报告查询中的编号用于归属过滤，不能代替任务/操作/报告 ID。删除环境后，其编号可用于已保留历史的查询，但不能再启动、创建任务或操作页面。

## 参数及失败规则

- `profile_number` 必须是 1 至 JavaScript 安全整数上限之间的整数，不接受数字字符串。
- 仍支持原有 `profile_id`。同时给出编号、UUID 或 page_scope 时，它们必须指向同一环境，冲突返回 `PROFILE_SELECTOR_MISMATCH`，执行器不会收到操作。
- 不存在或已删除的编号用于实时操作时返回 `PROFILE_NUMBER_NOT_FOUND`，不猜测相近编号或改选最近环境。
- 不允许在 create_profile 中指定编号；update_profile 的 profile_number 仅作为选择条件，不能修改编号。
- 编号不会改变模型开关、模型权限、认证方式或浏览器执行边界。

## 验证

相关测试为 `automation-profile-numbers.test.ts`、`automation-profile-number-ui.test.tsx` 和报告集成中的按编号用例。覆盖旧库迁移、多连接分配、删除与重启、导入、重名环境、界面重排、精确搜索、协议 schema、错误编号阻止执行、真实报告归属。

实际 Chromium 验收使用 `automation-report-browser.test.ts`：通过编号创建任务、导航和观察，再使用真实作用域执行动作、读取报告。测试使用独立临时环境及本地页面，没有操作用户现有环境或调用付费模型。

在 `apps/desktop` 下运行自动化测试。需要时使用 `MULTIZEN_TEST_SQLITE_MODULE` 指向独立的 Node ABI 测试模块，`MULTIZEN_REPORT_BROWSER_EXECUTABLE` 指定 Chromium 可执行文件，不覆盖桌面程序的原生依赖：

```powershell
node node_modules/vitest/vitest.mjs run --config vitest.automation.config.ts --maxWorkers=2
```

当前验收：12 项新增检查及 312 项既有自动化检查，合计 324/324 通过；desktop、mcp-server、profile-manager 类型检查、三语言检查和桌面生产构建通过。验收使用独立测试数据库，未迁移用户正在使用的数据库；旧环境在启动包含本改动的新版程序时自动补号。机器可读记录见 [acceptance.json](acceptance.json)。
