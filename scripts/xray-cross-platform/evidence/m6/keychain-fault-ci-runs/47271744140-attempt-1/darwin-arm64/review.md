# ARM KF01 原始证据复核

候选：`03eccf4252986472fb5093578d3c3a71f2501b0e7283d334a41847c36da54fff`。运行：[47271744140 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47271744140)，固定用例 `KF01-owner-after-seal`，执行标识 `b2566a7c-ea73-4a98-b55b-f345801c01fa`。

**ARM 的故障恢复原件独立复核通过，真实 artifact 符合现有 K3 decoder 契约；本轮整体运行不能获得 K3 准入。** 主任务提供的登录 UI 显示 ARM 的 run、recover、collect、最终门禁均成功，但整体运行 Failure、28 分 33 秒。Intel 在同 job 正常 K2a 前置身份查询阶段失败，没有执行该故障。

- 原始 artifact `15812396298`：1,026,143 字节，SHA-256 `a1b8b6244e32bfbca5d6bc3351b6115bd85a16b2c5b35e85a744c4057bfe20e0`，96 个条目、展开 2,662,428 字节。保留原 ZIP、UI 元数据和全部解包原字节。
- 原样调用 `decodeBusinessFaultArtifact` 通过；分别以原始 case-report 和 collection 调用生产 reducer，两次结果与原始 reduction 完全一致，均为 `PASS_RECOVERY_VERIFIED`，没有改写验证条件。
- 410 项原始 source 声明全部与候选 Git blob 的 SHA-256 一致。实际执行的生产解析/验证静态 import 闭包 39 模块逐个核对；另一个未执行测试 fixture 的本地差异已单独证实仅为 87 处 CRLF/LF 混合换行，统一 LF 后无代码差异。
- 前置 `47266798856` attempt 1 的归档 API 元数据绑定同完整 SHA、正常 product workflow、completed/success；两架构各 19 份 K2a 原件及原 ZIP，与之前保留的 UI 摘要绑定材料逐字节一致。本轮没有重新访问 API。
- 只对已登记 owner PID `78843`、start `1796361765591306`、UID `501` 发送一次 `SIGKILL`。两次动作前进程/镜像观察及最后复查通过，最后复查至发信号间隔约 5.186 ms，随后 owner absent；没有向 guardian 或任意名称匹配进程发送故障信号。
- 创建、设置和 partition 三阶段六份不可变记录全部连通，最终设备/inode 与封存原件一致；权限保留 A/B/D 精确三 cdhash，不存在宽 partition 放行。
- owner、guardian 和 20 个登记 actor 均确认 absent，20 个所属进程组没有存活匹配；原账户配置恢复、私有 Keychain 缺失检查均通过，guardian 记录 `OWNER_EXITED_RECOVERY_ONLY`。

原始故障 fixture 仍为 `RUNNING`，其原生 gate 是 `NOT_EXECUTED`；`fixture-before-recovery.json` 与 fixture 原字节一致。恢复通过仅证明这个固定故障的恢复结果，不把该 fixture 改成 PASS，也不代表已执行 K3 业务或其他故障用例。

证据：[独立判定](independent-review.json)、[源码绑定](source-binding-review.json)、[前置原包与 API 绑定](prerequisite-originals-review.json)、[原件清单](archive-inventory.json)、[原始 ZIP](artifact.zip)、[UI 元数据原字节](artifact-list-metadata.json)、[未执行 fixture 换行观察](unused-test-fixture-eol-observation.json)。所有业务/发布/API间隙覆盖资格仍为 false。本审查没有执行原生故障、恢复、Keychain 或信号操作。
