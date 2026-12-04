# a119 Windows：原生 NSIS 四阶段通过，留存被 JSON 整数精度阻断

[run 47238435196](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47238435196)，attempt 1，候选 `a11960e1ded350aced7d30f758c4532ad17075f7b460607e14ab5c5462d660fa` 的 Windows 原始 [gate](../evidence/m6/retained-windows-ci-runs/47238435196/win32-x64/retained-text/raw/installer-semver/gate.json) 与 [runtime](../evidence/m6/retained-windows-ci-runs/47238435196/win32-x64/retained-text/raw/installer-semver/runtime.json) 为 `PASS_WINDOWS_MANUAL_NSIS_SEMVER_ROUNDTRIP`。四次真实 NSIS 转换与 `A-create / B-upgrade / A-rollback / B-restored` 四个应用阶段均通过，每阶段 4 次请求，共 16 次；原 `final-session.json` 记录最终 B 恢复、无 pending transition。上述报告、摘要、原始阶段结果和独立保存的同轮工件已核对。

发行留存仍失败。原 [receipt.json](../evidence/m6/retained-windows-ci-runs/47238435196/win32-x64/retained-text/receipt.json) 是 `INCOMPLETE_NATIVE_RELEASE_RECEIPT`，`installer-before-retention` 阶段报 `ORIGINAL_ENCRYPTED_CREDENTIALS_CHANGED`，后续阻断原 NSIS 复制，`artifacts:[]`。这份 [artifact 15791341889](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47238435196/artifacts/15791341889) 仅有元数据，大小 3,725,458 字节，SHA256 为 `1cc1343e383ad9f1c0239793cad701038511356ffca06d7740464a513df8bd3b`；没有安装器二进制。本记录不把原生 gate PASS 扩大为 retained 安装器或最终发行资格。

下载按给定的 Actions 摘要唯一匹配，42 个 ZIP 原件全部逐字节保存，41 个 receipt 文件引用摘要通过，1,288 个 canonical Git 源码文件、原 yarn.lock、source-binding、producer 源码和 run/job 身份均与该候选绑定。对应的 raw 文件还与独立导入的 M4、A-B-A、B-D-B、installer-semver 工件比较一致；retained 独有的 builder 与 original-baseline-build 原件单独保留。详见 [review-checks.json](../evidence/m6/retained-windows-ci-runs/47238435196/win32-x64/review-checks.json)。本次未修改 Downloads 或旧原始证据。

根因是文件身份字段经过 JavaScript Number 后失去精度。四份 Python 原始密文快照完全相同，其中 `databaseFiles[0].device` 是 `7831860794061730932`，`mtimeNs` 是 `1796345962109311400`；原 runtime 中分别变成 `7831860794061731000` 和 `1796345962109311500`。这两个值均超过 `2^53`。真实 Node 的 `JSON.parse` 后再 `JSON.stringify` 能逐对象复现四阶段 runtime 中的快照，差异只出现在这两个整数；数据库 SHA256、字节数、密文摘要和凭据列表保持一致。读取该候选精确 Git blobs 中的 `installer.py / updater.py / canonical.py` 后重跑只读原件验证，同样得到原错误。因此是报告表示丢失了精确身份，旧报告仍必须拒绝完整相等检查。

后续代码修复将 [ciphertext-snapshot.py](compatibility/posix/ciphertext-snapshot.py) 的新报告升级为 schemaVersion 2，`device`、`inode`、`mtimeNs` 从 Python 原始整数直接输出规范十进制字符串。受大小约束的 `bytes` 和文件 mode 仍为整数。SQLite 继续使用 `mode=ro&immutable=1` 与 `query_only`，读取前后仍严格比较原文件及 sidecar 的身份、字节数和摘要；不做 checkpoint、数据库编辑或解密，也不将旧报告数字转字符串“修复”。

[独立 installer 验证器](release/installer.py) 明确要求新版 schema 和规范十进制身份，拒绝数字、前导零、指数、小数和空白等表示，继续要求阶段嵌入快照与原始快照完整相等、数据库文件摘要及字节数合法、真实凭据摘要跨阶段不变。没有浮点容差、四舍五入、丢弃身份字段或绕过原件摘要。`compatibility/disabled/runtime-contract.mjs` 同步更新 helper 固定源码摘要，使 Windows/Mac/Linux 的 B-D-B 继续使用实际冻结的 helper 原字节。

本地 6 项 SQLite 快照测试、15 项 Windows installer 完整证据图测试及 2 项 helper 摘要/真实 Git CRLF checkout 测试通过；相关 producer 测试 10 项通过、1 项因未提供显式原生证据路径按既有规则跳过，aggregate 30 项通过。回归包含真实 SQLite 原字节不变、超过 `2^53` 的 device/inode/mtime、真实 JavaScript JSON 往返、单个末位身份变化仍拒绝、数字/非规范表示拒绝，以及原数据库哈希/字节数变化仍拒绝。本地诊断使用 Python 3.11 与 Node 26.8.1；这项 JSON 与验收器回归不代替固定 Node 22.23.5 的原生 CI、真实 NSIS 重跑或新候选安装器留存。

旧收据与原始 FAIL/INCOMPLETE 保留；新的字符串表示只适用于后续候选。Windows 安装器完整留存、Mac Keychain、最低 macOS 13、自动更新及五平台同候选发布各自仍需其独立证据。
