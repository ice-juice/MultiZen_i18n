# KF01 双目标原始证据复核：47286866312

候选：`7fa3e1fb53b0dbec708087fc891b9b827ee82dd886a237899475ef494e432e8e`，前置正常 K2a：`47282665988`。运行：[47286866312 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47286866312)，最终 **Failure，35 分 1 秒**。

| 范围 | ARM | Intel |
| --- | --- | --- |
| 原始 fault execution | PASS_RECOVERY_VERIFIED | FAIL_RECOVERY_UNKNOWN |
| 后续独立恢复/collection 重算 | 通过 | 通过，仅授恢复结论 |
| 现有 K3 artifact decoder | 接受 ARM 原件 | 正确拒绝原执行失败 |
| 原 fixture 状态 | RUNNING，原字节保留 | RUNNING，原字节保留 |

**整体 KF01 与 K3 准入保持 false。** Intel 首次恢复和收集分别报 `FAULT_FILE_CHANGED_WHILE_READ`；具体数字和调用顺序限制保留于 [Intel 复核](darwin-x64/review.md)。后续恢复通过不修复原执行资格。

两原 ZIP 摘要与最终登录 UI 元数据一致，共 192 个原始条目逐字节验证。各目标 411 份源码绑定同完整候选，前置双 Mac 正常 K2a 原件及归档 API 元数据一致；信号与身份链通过，后续账户恢复、私有 Keychain 缺失以及登记 actor/group 停止均有原始证据。没有网络查询、原生动作或源码变更。

证据：[整体判定](review.json)、[最终 UI 元数据原字节](final-artifact-list-metadata.json)、[ARM 复核](darwin-arm64/review.md)、[Intel 复核](darwin-x64/review.md)。保留两个原 ZIP、原报告和两次不同结果的范围，不启动其他 case，不授业务或发布资格。
