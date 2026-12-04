# Windows 当前候选原件复核

候选 `3f4d71b728b68dadab50d732324c81793adfb83e4a96d9336ea1d48ce658859c`，[run 47336918971 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47336918971)，Windows job `145054545408`。原件记录环境为原生 AMD64、Windows Server 2025，未使用模拟架构。

**Windows 当前范围的原件验收复核通过。** 独立核对候选 Git blob 后，使用其原始 adapter 重新计算六项要求，结果与先前 retained review 一致，原 receipt 为 `PASS_NATIVE_RELEASE_RECEIPT`、blockers 为空。

| 范围 | 原件结论 |
| --- | --- |
| 产品、运行时 | 产品门禁、实际完整应用及普通/共享场景通过 |
| NSIS 安装 | 全新每用户安装 B、安装后冷启动及受测包绑定通过 |
| 应用数据 A→B→A | 3 次真实应用启动、12 次真实路由请求；复用数据且未由 harness 编辑数据库 |
| 声明禁用 B→D→B | 9 次真实认证成功、3 次明确策略拒绝；恢复 B 后可继续使用原凭据 |
| 手动 NSIS A→B→A→B | 0.4.6→0.4.7→0.4.6→0.4.7，4 次实际安装转换、16 次真实路由请求，原 B 的文件、保护属性及注册信息恢复 |
| 包内 updater 配置 | 原始配置字节和候选绑定通过；未执行自动更新 |

保留版 artifact `15843462676`，ZIP 为 110,707,503 字节，SHA-256 `0f37160e999608efdf40fc47934f06e40f65bf544270da8d84f6d752a5b4580b`。其中实际 NSIS `MultiZen-0.4.7-win32-x64-setup.exe` 为 **106,878,692 字节**，SHA-256 `50ab095200f23f1e3f8f2e1386cc5c3b37f6818b0b30daa7db0e409badfe8cc1`；安装记录、手动转换和保留安装器的六项 payload 摘要一致。安装器只保留在原下载及本地审查缓存，未加入本次提交或执行。

43 个 retained 原始成员全部与 ZIP 和已提取文件一致，其中 42 份文本原件保留入库。23 份审查 adapter 文件绑定候选原始 Git blob，canonical manifest 为 1,338 项；Windows 产品环境有 324 项源码绑定。原 receipt 的 42 个引用及 Windows producer 的 CRLF checkout 表示均由候选代码复核。未修改原件换行。

另外逐字节复核 disabled、installer-semver、roundtrip 三份独立 ZIP 的全部 **100 个原始成员**，并重新核对各自源码映射和 gate 的 run/attempt/candidate。retained 与这些归档及已导入 M4 产品证据有 34 份相同原件；`builder.json` 和 `original-baseline-build.json` 只存在于 retained 的对应路径，其绑定仍由手动安装 adapter 验证。归档清单和每个成员摘要见 [独立复核记录](independent-review.json)。

手动安装序列开始时已存在 M4 安装的 B，第一次实际转换是 **B→A**，所以 `cleanFirstAInstallValidated=false`、整体 `installerSemverValidationComplete=false` 保持不变。四阶段使用相同账户和任务专用加密 userData；原始检查证明安装器正常退出、应用及运行时回收、凭据持续可用、最终 B 恢复。该序列不包含浏览器内核升级或新的 UI renderer sandbox 验收。

保留的 API run/job 快照均为 `in_progress`、`conclusion=null`。8 个相关产品、安装、应用兼容、禁用策略和手动安装步骤已明确 `completed/success`；这不证明整条 run/job 的最终状态。页面 metadata 同样是运行中快照，没有把其它平台的状态合并成 Windows 或全平台成功。

本轮 compile 导入目录只有 `darwin-arm64` 和 `darwin-x64` 两份 Keychain SDK 原件；Windows job 的该步骤为 `skipped`，不存在 Windows compile 原件。本提交仅包含 Windows native-review、disabled、installer-semver、roundtrip 本轮证据及本报告。

签名信任仍为 **unsigned / authenticodeTrusted=false**。自动更新、最低 Windows 版本、全新 A 安装、五平台同候选完整资格及发布授权均未由本轮授予完成。本次只离线读取原件和运行证据验证器，未启动应用、安装器、浏览器、CI 或全套测试。

证据：[独立交叉复核](independent-review.json)、[原 retained 审查](review-checks.json)、[原始 receipt](retained-text/receipt.json)、[原始 API job](retained-text/provenance/job.json)、[原始页面 metadata](artifact-ui.json)、[手动安装 gate](../../../installer-semver-ci-runs/47336918971/win32-x64/gate.json)、[应用兼容 gate](../../../roundtrip-ci-runs/47336918971/win32-x64/gate.json)、[禁用策略 gate](../../../disabled-ci-runs/47336918971/win32-x64/gate.json)。
