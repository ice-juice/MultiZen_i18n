# KF03 双目标原始证据复核

候选 `a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491`，[run 47321140860 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47321140860)，固定用例 `KF03-guardian-before-worker`，正常双架构 K2a 前置 `47315651996` attempt 1。最终登录页面记录为 **Failure、42 分 42 秒**。

**ARM 首次 KF03 故障恢复原件通过；Intel 正常 Keychain 前置失败，未进入故障执行。因此本次运行不满足双目标 KF03/K3 准入。** ARM 成功不能补足 Intel 未执行，正常门禁失败后的独立清理也不等于完成故障用例。

| 项目 | darwin-arm64 | darwin-x64 |
| --- | --- | --- |
| Job | 145000716994，Success，15m43s | 145000717023，Failure，26m27s |
| 保存的原件 | KF03 故障 ZIP，96 条目 | 正常前置 ZIP，3 个 JSON |
| Artifact ID | 15837119591 | 15834793348 |
| ZIP 字节数 | 1032470 | 71852 |
| 原始结果 | 首次 case PASS_RECOVERY_VERIFIED | 正常 fixture FAIL / NATIVE_HELPER_FAILED_process_1 |
| 故障执行 | guardian 唯一 SIGKILL，恢复通过 | 执行、故障恢复及采集均 skipped |
| 回收结果 | 20 个 actor、20 个自有进程组清空 | 正常失败恢复报告 45 个 actor absent、33 个自有组清空 |

ARM ZIP SHA-256 为 `424c4498630c1d35f191c9ba6e4dd19287c23891a16d13850607a142855d024c`；Intel 正常前置 ZIP SHA-256 为 `cc2e6f32d231155e162a47ffaa41f806ce87bc8bbea5ddcb20c7ddbdbf8be909`。两份 ZIP、99 个原始条目和页面记录均保留原字节。两目标的 411 项源码映射一致并绑定精确候选 Git blob。因共享工作树已有后续修复，ARM 复核使用隔离的 a175 原始 Git blob：40 个静态 import 模块及 2 个 package manifest；没有执行 artifact 内代码。

ARM 由候选生产 decoder 验证 ZIP，对原 case-report 与 collection 分别执行生产 reducer，结果完全等于原 reduction 及内嵌判定。首次 case 自身已包含完整 originals、独立恢复与 reduction，没有依靠后续 collection 补救失败。前置两个 K2a ZIP 与已保全的同源双目标原件逐字节相同，每个 19 个条目；当前 ARM job 的 A/B/D/A 正常访问和独立恢复也通过。

ARM 唯一受击对象为 guardian PID `79968`、start `1796384495250287`，身份前后校验通过，最终查询至 SIGKILL 约 9.158 ms，之后明确 absent。原 fixture 保持 `FAIL / GUARDIAN_LOST_BEFORE_SIDE_EFFECT`，probe 列表为空、worker 未 ready，owner 消费固定 release 后未进入下一项业务副作用；没有伪造被终止 guardian 的报告。停止见证、最终 journal、三阶段六份创建身份记录和原配置快照相互绑定，恢复前后 fixture 字节不变。独立恢复确认所有登记 actor absent、自有进程组无残留、原账户配置恢复且私有 Keychain 不存在。

Intel 原始正常检查已经记录 A、B 两项 PASS；D 已开始但未返回成功。树观察 PID `71791` 的原始诊断为 BSD 返回 0 字节/ESRCH，同时 `kill(pid,0)` 返回 0；原查询没有 expected 身份、没有重查，此 Renderer 也不是 lease 直接持有的 Popen。该证据不能推出进程已消失、僵尸、权限失败或确定根因。恢复报告中同 start actor 后来 absent，不可倒推首次观察已成功。Intel 仅有正常前置三个 JSON，完整独立 journal/创建图不在该归档中；结论限于原恢复报告和绑定检查。

ARM 页面保留了正常检查、故障执行、独立故障恢复、独立 reduce、最终门禁 5 个成功图标；本次页面未显示各步耗时，未补写。Intel 页面明确正常检查失败、独立正常恢复成功、三项故障动作 skipped、最终门禁失败。最终页面和 job 注释原样保留，页面证据不替代原件复算；本次没有重新请求 Actions API。

证据：[汇总 JSON](review.json)、[最终页面原文](final-artifact-list-metadata.json)、[冻结源码绑定](frozen-code-binding.json)、[ARM 原件复核](darwin-arm64/review.md)、[Intel 正常前置失败复核](darwin-x64/normal-precondition/review.md)、[ARM 步骤页面](darwin-arm64/job-steps-ui.json)、[Intel 步骤页面](darwin-x64/normal-precondition/job-steps-ui.json)。本轮仅离线审查；未运行 Keychain、原生进程、信号、CI 或网络动作，也没有授予 K3 业务、发布、其它故障或额外 write-intent/API 窗口资格。
