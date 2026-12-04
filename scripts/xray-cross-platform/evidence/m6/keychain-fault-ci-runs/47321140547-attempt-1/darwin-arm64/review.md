# KF02 ARM：注入已确认，恢复失败

候选 `a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491`，运行 [47321140547 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47321140547)，execution `468610c8-4312-42c0-9252-bd6ece6909ba`。

**保留原始 `FAIL_RECOVERY_UNKNOWN`。** 该目标正常 K2a 通过，随后原始 KF02 checkpoint 和 worker 注入已确认，但清理在 `stop_actors` 阶段遇到 `NATIVE_HELPER_FAILED_process_1`。原 cleanup 的停止、配置恢复和私有 Keychain 删除标志均为 false；guardian 拒绝覆盖先前失败，独立 recovery 也以 `RECOVERY_PREVIOUS_CLEANUP_FAILED` 停止，`recoveryInvoked=false`。不能授予恢复、K3、业务或发布资格。

- 原 artifact `15838971346`，946443 字节，SHA-256 `fffaaec60e1ddf1e325bd3032373bfc6320166874ee13398b9dd52cf9d4c75cb`；96 项 ZIP 条目逐字节保存。
- 411 项源码声明与固定候选 Git blob 一致，生产 decoder、reducer、checkpoint、停止见证和身份链均使用隔离的 40 模块候选闭包，执行前后校验哈希。前置 `47315651996` 双 Mac 原 ZIP 和各 19 项原件保持一致。
- 真实 Node worker PID/PGID `82583` → A 主进程 PID/PGID `82705` → GPU `82807`、helper `82811`、Renderer `82852` 构成完整五节点树。应用组和 worker 组不同，两个活组长均在该树中且已登记。真实 A safeStorage 请求一次，83 字节加密结果成功回读，未保存业务数据。
- 唯一故障注入为 worker `82583` 的一次 SIGKILL，动作前两次完整身份和映像核验、动作时最终核验、之后 absent 原件及 release-consumed 均有效。最终核验距信号约 8.392 ms。
- checkpoint journal 与最终 journal **字节完全相同**；19 个 actor、16 个 ownedGroups 均未丢失。这只证明记录完整，不能证明停止或恢复成功。最终 recovery 没有 actorObservations 或进程组空集证据。
- 原 fixture 保持 `FAIL / FAULT_INJECTION_CONFIRMED_KF02-worker-native-ready`，恢复前后字节一致。生产 decoder 严格拒绝缺少根 `reduction.json`；原 case 与 collection 分别独立 reduce 均拒绝缺少 `packages-after.json`。

失败原因的证据边界：fixture 的 diagnostics 在进入 `finally/restore` **之前**复制；其末条记录是 worker 已 absent，nativeFailure 为 null。后续 cleanup 仅导出通用 `process_1` 错误，没有失败 PID、errno、`stop_actors` 内部子阶段或清理信号序列。现有证据能定位到进程停止阶段，不能区分组扫描、发信号前核验或停止等待，不能认定与 Intel Renderer 的 BSD 瞬态相同，也不能认定僵尸进程。新只读后代重查仅适用于 live-parent 的 observe-tree，不能据此宣称已修复本次清理错误。

两次完整树 walk 和控制器组枚举的原始快照未序列化；对应执行路径可由精确源码绑定与成功 checkpoint/injection 证实，但本复核没有声称重放不存在的快照。独立交叉复核得到相同边界。

证据：[结构化失败复核](independent-failure-review.json)、[独立交叉复核](independent-crosscheck.json)、[源码绑定](source-binding-review.json)、[前置原件](prerequisite-originals-review.json)、[条目清单](archive-inventory.json)、[步骤 UI 原字节](job-step-ui-metadata.json)、[原 ZIP](artifact.zip)。复核没有执行新的原生进程、Keychain 或信号操作。
