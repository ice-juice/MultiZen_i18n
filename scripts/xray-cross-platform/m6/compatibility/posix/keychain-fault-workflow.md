# K2a 原件输出与单项 K2b 工作流

此接线尚未原生验收。普通验证分支的 push、未显式选 fault 的 workflow_call 和手动运行保持正常 `gate`；不会自动执行 K3 业务。macOS 13 依用户安排继续待实机验证。

正常运行在两个 Mac 架构各自完成本 job 的真实 A/B/D、K2a 和独立恢复之后，调用 `keychain-fault-intake.mjs export`，输出固定 `evidence/keychain-fixture/<target>/k2a-proof/`。独立上传名为 `xray-m6-keychain-k2a-<target>-<attempt>`。原始失败不产生通过原件；只有编译、准备、失败后清理或单个架构通过，都不足以提供 K2b 前置。

手动 fault 运行的参数为：

- `mac_keychain_validation=fault`。
- `mac_keychain_fault_case` 从 `KF01-owner-after-seal`、`KF02-worker-native-ready`、`KF03-guardian-before-worker`、`KF04-owner-and-guardian` 中选一个。
- `mac_keychain_prerequisite_run_id` 是已完成前置 run 的正整数 ID。前置必须来自本仓库、固定工作流、当前完整候选 SHA，包含两架构同 attempt 的正常 K2a 原件。

fault 运行只分配两个 Mac 目标。最早的参数检查拒绝非手动 fault、未知 case、缺失/非法 run ID 和 Windows fault 目标。只读 GitHub intake 步骤验证来源、摘要与完整原件；`GH_TOKEN` 只在该步骤传入。之后仍对当前 runner 实际构建的 A/B/D 运行正常 K2a 与独立恢复，才用这些相同包建立新故障资源。不会复用另一 runner 的物理路径或随机签名字节。

单 case 的 `run` 上限 17 分钟，随后独立 `recover` 上限 6 分钟，`collect` 上限 3 分钟。run 失败时后两步仍执行，但已存在的 UNKNOWN 恢复不能删掉重试，也不能用成功清理覆盖原失败。最终门禁要求三个步骤都成功。用户取消工作流不构成恢复通过；取消或 runner 丢失时，缺失证据继续保持未知。

只上传固定 target/case 下的 JSON 报告，以及 collector 生成的原始 JSON、XML plist 和已验证的 K2a 元数据 ZIP。工作流不递归上传 `.runtime`、Keychain 文件、密码、原始 PTY、业务数据或应用包。故障证据不授予正常业务、登录钥匙串迁移、签名或发布资格。

四项故障须在同一完整源码候选上逐项运行；每次保留 run/attempt、原件和独立判定。当前工作流并发组会取消同分支的旧产品任务，因此必须等上一项完整结束再提交下一项 dispatch。接线或执行器源码改变后先重新取得双架构 K2a，不能将旧候选原件作为新候选的通过凭据。

隔离开发期间使用专用验证分支入口：默认 `main` 当前只有 `release.yml`，GitHub [手动触发规则](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)要求工作流先存在于默认分支，因此仅在验证分支添加 `workflow_dispatch` 还不能手动运行。新增 `xray-keychain-fault.yml` 仅响应**创建** `ci/xray-keychain-fault/<前置runId>/<固定case>`，用正整数和上述四项枚举严格解析分支；更新或删除已有分支不执行。它通过同提交的本地 reusable workflow 调用现有 product 流程，输入在 product 中再次与分支、创建事件逐项核对。

该入口不需要提前合入主分支。先在包含 wrapper 的最终完整 SHA 上取得双架构正常 K2a，再创建指向**同一 SHA**的专用分支。原件 intake 仍要求前置来自 `xray-product.yml` 的正常运行，不接受 wrapper 的顺带导出替代这一前置。`334f41a` 不含 wrapper，不能作为含 wrapper 的新提交的同源凭据。创建验证分支是明确的单项故障启动动作，必须等前置原件和当前账户恢复状态都合格后执行。

分支选择与 reusable 输入的 15 项本地正反例已通过，YAML/Bash 语法及同提交引用、只读权限、callee job 身份均已复审。尚未实际创建 fault 验证分支或执行原生故障。

本地接线检查覆盖 YAML、Bash、嵌入 Python 语法，正常/故障输入与拒绝路径、token 范围和先决条件。原生故障执行和恢复仍待这些前置实际满足。
