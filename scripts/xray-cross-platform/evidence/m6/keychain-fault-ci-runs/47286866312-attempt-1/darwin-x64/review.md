# Intel KF01 原失败与后续恢复复核

候选：`7fa3e1fb53b0dbec708087fc891b9b827ee82dd886a237899475ef494e432e8e`；运行：[47286866312 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47286866312)，artifact `15819253909`。原 ZIP SHA-256：`f93dde48d9d7030472c58c99b475b128d2f3461c1e3f9337a8e5f2ad04cf4372`。

**原执行失败，现有 K3 decoder 正确拒绝；后续恢复原件重算通过，仅证明恢复完成。** 原始 `case-report.json` 保持 `FAIL_RECOVERY_UNKNOWN`、`restoreVerified=false`，没有 `originals`、`recovery` 或 `independentReduction` 字段。

原始错误完整保留为：

```text
recoveryError:
FAULT_FILE_CHANGED_WHILE_READ
+ actual - expected

+ 12888576416
- 12888576415
            ^

reductionError:
FAULT_FILE_CHANGED_WHILE_READ
+ actual - expected

+ 12888576423
- 12888576422
            ^

```

主任务提供的原始 UI 时序：正常 K2a 成功（1 分 59 秒）→正常独立恢复成功（19 秒）→故障执行失败（1 分 41 秒）→后续独立故障恢复成功（1 分 46 秒）→收集成功（2 秒）→最终门禁失败，因为原 fault-run outcome 为 failure。

原样执行 `decodeBusinessFaultArtifact` 拒绝：`K3_ORIGINAL_FAULT_REPORT_NOT_PASS`。随后仅以原始 `collection.json` 的完整原件引用调用生产 reducer，重算得到 `PASS_RECOVERY_VERIFIED`，与原 `reduction.json` 及 collection 内结果一致；没有给缺失原件图的首次执行补造引用。

411 项源码和 39 个本地生产 import 模块均绑定同候选；前置 `47282665988` 双 Mac 原 ZIP/各 19 个文件一致，当前 job 正常 A/B/D/A 及独立恢复原件也通过。唯一 owner PID `98689` 的 SIGKILL 目标、两次前观测、最终复查和三阶段六份身份记录均通过。后续 owner/guardian 和 20 个登记 actor 均 absent，20 个进程组没有存活匹配，账户恢复及私有 Keychain 缺失验证通过。原故障 fixture 保持 `RUNNING`，恢复前后字节相同。

原 `originalFixtureStatus` 尚未写入，说明首错发生在 `waitStopped` 或其后的首次 fixture 读取返回之前；其中 `waitStopped` 反复读取活动 `journal.json` 是候选读点。原 AssertionError 没有路径和字段名，不能仅凭数字断定是哪个文件/inode。ZIP 中 `originals/` 时间是复制时间，不能替代文件产生或替换时序。

完整证据：[独立判定](independent-review.json)、[原始 ZIP](artifact.zip)、[源码绑定](source-binding-review.json)、[前置原件](prerequisite-originals-review.json)、[整体失败复核](../review.json)。本目标原执行、整体 KF01、K3 业务和发布资格均不通过；没有改写原错误或恢复记录。
