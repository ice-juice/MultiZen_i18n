# 47178164292 端口检查失败与最小修复

本轮两架构均完成 M5 unpacked、mounted 双浏览器及 M6 A-create-unsupported。B-enable-and-save 的四类真实请求均已完成；Python controller 在 end-stage 检查本代次端口时收到 `OSError: [Errno 98] Address already in use`，随后终止 harness，结果正确保持失败。

已确认的实现差异：Node 使用 `createServer.listen({host:'127.0.0.1',port,exclusive:true})`，Python 只做无 SO_REUSEADDR 的 `socket.bind`。真实 host 的 listener 本身启用 SO_REUSEADDR 并明确关闭 SO_REUSEPORT。这些检查的 TCP 回收语义并不相同。

旧原生报告没有当时的 `/proc/net/tcp`、`tcp6` 快照，所以不能将该次 EADDRINUSE 诊断为已证实的 TIME_WAIT。x64 记录的 core 为 PID 15757/start 64895、端口 41339；ARM 为 PID 16523/start 84339、端口 43263。结束阶段中 host 已有 missing 观察，异常后 core 也被独立观察为 missing；这些事实仍不能替代事发时内核 socket 状态。

另有报告保存缺口：执行器在 end-stage ACK 之后才保存本阶段 finally 清理信息，controller 先终止它时 raw 只保留 RUNNING。现在在 ACK 前保存清理原始观察及 `PENDING_CONTROLLER_ACK`，失败不会伪造租约完成。

## 独立端口证明

新 `roundtrip-ports.py` 仅在普通用户 controller 运行。步骤如下：

1. core/fixture 存活登记时保存 network namespace 的 device/inode，同时复核原 PID/start/executable identity 和普通 controller 的 namespace 相同。
2. 回收前确认已保存 actor 的真实状态为 missing、不同 start 的 PID 或同 start 已停止；身份不可读、同 start 的 inode/owner 变化以及仍运行状态均失败。
3. 有界读取同 namespace 的 tcp/tcp6，仅比较 IPv4 loopback 目标端口及会冲突的 IPv4/IPv6 wildcard、mapped 地址。无关端口和 TIME_WAIT 倒计时不影响比较。
4. 只允许空集或 kernel TIME_WAIT（state 06、inode 0、timerActive 03）。任何 LISTEN、已连接、关闭中的活动 socket、未知状态或表读取失败均失败。
5. 空集使用普通 bind+listen；仅 TIME_WAIT 集合才启用 SO_REUSEADDR。始终不设置 SO_REUSEPORT。探针保持监听时读取 /proc，确认精确 fd inode 对应唯一探针 listener，其余目标行仍满足前述条件。
6. 探针关闭后再次核目标行、actor 和 namespace；只有前/中/后稳定才能通过。TIME_WAIT 自然消失可在同一截止时间内重新取证，新增/未知行不放行。不重试任何 AppArmor mutation。

每次端口证明上限为 5 秒，并受既有 cleanup 的同一绝对 deadline 限制。每个 sample 和失败原因即使遇到 controller 异常也保存。actor 状态机仍须等所有 actor 退出、完整端口证明及既有 policy cleanup 后才能推进阶段。

`source_files()` 原有规则已冻结本目录所有 `.py/.mjs/.json` 文件，因此新增模块和测试进入 exact Git/source hash 验证。root worker 不调用端口模块，不新增对可变工作树的 root import。原四个 frozen worker 源文件、AppArmor 权限文本、八步/六步账本、root 修改的 sessionId/release/workflow 均不改动。

## 本地回归边界

在 WSL2 Alpine x64 上使用 task `.runtime` 内的官方便携 Python 3.12.16；归档 SHA256 为 `ad900e9a764790468b375d17864924907ff7d35cfeea9d43369f41cacfeddb2d`，实际解释器与归档成员摘要一致。未安装系统包、修改用户或运行产品/AppArmor。

- 38 项 M6 Python 检查通过，包括 11 项端口检查，零跳过。
- 将测试进程的 real/effective/saved UID/GID 全部降为 65534、清空补充组后，11 项端口检查再次通过；只修改测试进程自身身份。
- 真正的普通 listener、SO_REUSEADDR listener、SO_REUSEADDR+SO_REUSEPORT listener 均被拒绝，原服务仍可接受连接。
- 真正的只 bind 未 listen 的 reuse reservation 被拒绝，之后原 reservation 仍可 listen。
- 真正的 TIME_WAIT 复现裸 bind 的 errno 98；新证明记录 state 06/inode 0 和独立 PID/start 退出，完成排他探针监听及前后快照后通过。
- 未知 actor、读表失败、活动 socket、目标 namespace 改变、观察期间出现竞争 listener、缺失探针观察、超时均拒绝；自然 TIME_WAIT 消失只重取只读证明。

本地证据在 `.runtime/port-tests/native-regression.json` 与 `native-regression-unprivileged.json`，明确标记 `nativeProductAcceptance:false`。这是 Linux socket 语义回归，不代表 Ubuntu x64/ARM64 的完整 A-B-A-B 已通过，也不补写旧 run 缺失的事实。

本批还修正 Linux 阶段必须包含的运行时角色为 host/core：Linux 的真实实现使用父死亡保护，不要求 Mac 专用 guardian。所有实际观察到的后代仍登记和清理；缺失 host 或 core 的回归仍拒绝。Mac 合同没有修改。
