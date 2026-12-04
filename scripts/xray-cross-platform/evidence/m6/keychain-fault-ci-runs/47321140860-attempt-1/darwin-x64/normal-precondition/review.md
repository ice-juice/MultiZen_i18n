# KF03 Intel：正常前置失败，故障未执行

候选 `a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491`，[run 47321140860](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47321140860)，attempt 1，Intel job `145000717023`。本目录保留的是正常 Keychain 前置的失败证据，不是 KF03 故障执行包。

原始 artifact `15834793348` 为 71,852 字节，SHA256 `cc2e6f32d231155e162a47ffaa41f806ce87bc8bbea5ddcb20c7ddbdbf8be909`。ZIP、environment/fixture/recovery 三份 JSON、制品页面及步骤页面原文均先按原字节保存，再开展复核。三份报告的 411 项源码映射一致，逐项绑定到候选原始 Git blob。

**正常 fixture 保持 FAIL；独立恢复通过；Intel KF03 故障步骤没有执行。** 步骤页面记录正常检查 2m25s 失败、正常独立恢复 22s 成功，故障 run/recover/collect 均 skipped，最终故障门禁失败。该运行的 ARM 目标当时仍进行中，不能以这一阶段页面推断其结果。

原件中的正常探测实际是 **A、B 两项 `PASS_REAL_SAFESTORAGE`**，并非零项；D 已启动，但未形成第三项成功 probe。总 `nativeGate.status` 为 `NOT_EXECUTED`，原失败为 `NATIVE_HELPER_FAILED_process_1`。

原生错误原文：

```text
KEYCHAIN_PROCESS_OBSERVATION:phase=bsd pid=71791 bytes=0 errno=3 expected=136 killResult=0 killErrno=0
KEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0
```

这表示同一次 helper 中，BSD 身份查询返回 0 字节和 ESRCH，随后 `kill(pid, 0)` 返回成功。按候选 C 实现，只有 `kill(pid,0)` 明确返回 `-1/ESRCH` 才可判 absent；本次不能证明进程已不存在，也不能确定是 zombie、权限问题或 PID 更替。

八条有界 `processObservations` 中，此前曾完整观察到同一个 D Renderer：PID `71791`、start `1796383506624789`、UID `501`、PPID/PGID `71746`。其父 D 主进程 `71746` 的父为 Node worker `71725`，worker 的父为 lease owner `70654`。失败发生在 `observe-tree` 的后代查询，原记录没有 `expected` 字段；候选 `observe_tree` 只给根 worker 传 expected，后代传空。

失败前后 lease 持有的 Popen 仅包括仍运行的 guardian `70657`、worker `71725` 和已退出的 native child `71719`。Renderer `71791` 不是 lease 的直接 Popen child，也没有在失败后被该 lease 新近 reap。因此现有“精确直接子进程刚被 reap 才允许一次原生复查”条件未满足，`processRechecks=[]` 符合原严格边界。这与 KF02 的多进程组检查点修复不是同一触发路径；本次尚未进入任何故障注入。

独立 recovery 原报告为 `PASS_INDEPENDENT_KEYCHAIN_RECOVERY`、exit 0、`fixtureStatusModified=false`。environment 摘要、config 摘要、helper 摘要和同源码/run/attempt/架构已交叉核对；owner、guardian 和 45 个记录 actor 均 absent，包括上述 worker、D 主进程和 Renderer 的原 start。33 个登记组的完整列表没有匹配进程。fixture、guardian 与 recovery 的恢复配置均等于原账户快照，私有 Keychain 缺失验证通过。这份三 JSON 归档不含完整 journal/创建图，故本复核只确认其原恢复报告及互相绑定，不替代完整正常 K2a 或故障资格。

证据：[独立复核 JSON](independent-review.json)、[411 项源码绑定](source-binding-review.json)、[原件清单](archive-inventory.json)、[原始 ZIP](artifact.zip)、[原 fixture](fixture.json)、[独立 recovery](recovery.json)、[步骤页面](job-steps-ui.json)。原始 FAIL 保留；没有修改源码、重跑 CI、执行原生进程或信号，也不授予 KF03、K3 或发布通过。
