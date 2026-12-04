# 双 Mac 原生进程补查复核

候选：`7fa3e1fb53b0dbec708087fc891b9b827ee82dd886a237899475ef494e432e8e`。运行：[47282181382](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47282181382)，attempt 1；主任务提供的登录 UI 记录为 Success、53 秒。

**两架构原生探针均真实触发了一次自有进程补查，独立复核通过。** 生产 `validateProcessLifecycleProbe` 对两份原始 `compile.json` 均通过，`recheckExercised` 均为 `true`。

| 观察 | macOS arm64 | macOS x64 |
| --- | --- | --- |
| 自有子进程 PID | 1438 | 5280 |
| 首次查询 | BSD 返回 0 字节、errno 3；`kill(pid,0)` 成功，身份 UNKNOWN | 同左 |
| 查询前/失败后 poll | `None` → 37，持有同一 Popen | 同左 |
| 唯一补查 | `kill(pid,0)=-1/ESRCH`，明确 absent | 同左 |
| 最终检查 | 再次明确 ESRCH absent | 同左 |
| 原始失败 | 完整保留在 first observation/recheck pair | 同左 |

两份 ZIP 与主任务提供的精确 SHA-256 一致，解包的 `compile.json` 与导入原件逐字节相同。报告的 7 份源文件摘要均匹配候选 Git blob，本地对应代码仅允许已证实的 CRLF/LF 表示差异；实际执行的 Node 验证器静态 import 闭包为其中 2 个模块。另按 C 中固定诊断格式独立重建三次 stderr，字节长度和 SHA-256 均与原报告吻合。

原包：[arm64](darwin-arm64/artifact.zip)、[x64](darwin-x64/artifact.zip)。原报告：[arm64](darwin-arm64/compile.json)、[x64](darwin-x64/compile.json)。完整复核见 [review.json](review.json)，原导入和源码核对见 [下载记录](verified-downloads.json)、[源码绑定](source-binding-review.json)。

此结果证明受控原生退出/回收场景实际经过新补查路径。它不能反推旧 Intel 故障根因，也不授予正常 K2a、固定故障、K3 业务或发布资格；后续验证必须继续绑定同一完整候选。本复核没有重新执行原生进程、Keychain 或信号操作。
