# 首次 KF01 支撑阶段原件复核

候选 `03eccf4252986472fb5093578d3c3a71f2501b0e7283d334a41847c36da54fff`，run `47271744140`，attempt `1`。本复核只覆盖 M4、Keychain 编译、正常 fixture、Mac A 准备和 D 准备的两架构原件，不评价 ARM 故障目录。

10 个下载 ZIP 的 SHA256 均与留存的运行页面制品清单一致；全部 290 个成员在 evidence 中存在并逐字节相等，无遗漏。复核前后 290 个原件及 5 份下载清单共 295 个文件摘要未变。

使用现有 `review-ci-source-binding.py` 对指定发布仓库的精确候选 Git blob 校验：五个阶段、10 组架构/阶段、共 2964 项绑定，去重 410 个源码路径，全部为原始 Git 字节。

| 阶段 | 每架构源码绑定 | 两架构原件数 | 原始结果 |
| --- | ---: | ---: | --- |
| M4 产品/安装 | 324 | 174 | 两架构 PASS |
| Keychain 编译 | 3 | 2 | 两架构仅编译/检查 PASS |
| 正常 Keychain fixture | 410 | 6 | ARM PASS；Intel FAIL |
| Mac A 准备 | 335 | 60 | 两架构准备 PASS |
| Mac D 准备 | 410 | 48 | 两架构准备 PASS |

Intel 正常 fixture 记录 A、B、D 三次 `PASS_REAL_SAFESTORAGE`，均完成一次请求、加解密往返和各探测的 cleanup；随后发生 `NATIVE_HELPER_FAILED_process_1`，诊断原文为 `KEYCHAIN_FIXTURE:PROCESS_IDENTITY_UNKNOWN:0`。总 `nativeGate.status` 仍是 `NOT_EXECUTED`，不能把三次探测提升为完整正常门禁通过。

Intel guardian 为 `FAIL_CLEANUP_UNKNOWN / EARLIER_CLEANUP_FAILED`；独立 recovery 为 `FAIL_CLEANUP_UNKNOWN / RECOVERY_PREVIOUS_CLEANUP_FAILED`，且 `fixtureStatusModified=false`。清理、私有文件缺失和全部进程回收没有被证明，UNKNOWN 原样保留。现有原件不能确立 zombie 根因。

候选 workflow 要求正常 fixture 与独立恢复均成功才能导出本 job K2a，故障执行又要求该导出成功。Intel 的这些前置未满足，运行制品清单也没有 Intel fault artifact：Intel KF01 故障步骤未执行。ARM 的正常 fixture 记录 A/B/D/A 和独立恢复 PASS；ARM 实际故障原件另由专门审查处理。

[逐项摘要与引用](supporting-phase-review.json)保留各 ZIP 摘要、原件计数、源码绑定报告和失败字段引用。本复核不授予 KF01、K3 或发行通过；没有改写原件、源码、进度，也没有 stage、commit 或触发 CI。
