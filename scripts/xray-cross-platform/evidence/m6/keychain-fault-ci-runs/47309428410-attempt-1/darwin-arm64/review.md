# darwin-arm64 KF04 原始证据复核

候选：`18a40a70170865096c4d5735cd8fc709a0aae033634449fc99e17f2dd823dbdd`。运行：[47309428410 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47309428410)。固定用例 `KF04-owner-and-guardian`，execution `b90ae543-187b-4512-8e54-c41c0ab79f99`。

**本目标原始故障恢复证据复核通过，真实 ZIP 符合现有 K3 decoder 契约。** 本文件只授予目标用例恢复结论，整体运行最终状态和双目标 API job 准入另行审查。

- 原 artifact `15827154510`，1,027,463 字节，SHA-256 `d75e57a0e647397c62074c3a6cbe40ee84a213224198a32aa1bf83c60a1f10bd`；97 份条目保留原始字节。
- 原样调用生产 decoder，分别对 case-report 和 collection 独立 reduce，两次结果与原 reduction 完全一致。
- 411 份 source 声明逐项绑定候选 Git blob；本地生产静态 import 闭包 40 模块匹配候选，换行表示差异明确记录。
- 前置 `47296148974` attempt 1 的归档 API 元数据及两个原 ZIP 与已独立保存的双 Mac 正常 K2a 原件一致，每目标 19 份文件。当前 job 的 A/B/D/A 正常 K2a 及独立恢复原件也通过。
- 严格按 guardian PID `74246` → owner PID `74243` 顺序各发送一次 SIGKILL；两目标都有动作前两次查询、最终身份复查及独立 stopped 原件，之后明确 absent。最终复查至信号分别约 6.677 / 3.949 ms；owner 动作前观测开始晚于 guardian 信号。
- 三阶段六份身份记录完整，A/B/D 精确 cdhash partition 与封存身份一致。owner、guardian 及 20 个登记 actor 均 absent，20 个自有进程组没有存活匹配；账户配置恢复和私有 Keychain 缺失验证通过。
- 原故障 fixture 保持 `RUNNING`、native gate `NOT_EXECUTED`；恢复前后原字节相同，未被改写为成功。
- guardian 在恢复前被杀，原件图明确为 `guardian.json NOT_GENERATED`，没有伪造 guardian 恢复报告；恢复由独立恢复阶段验证。没有 worker-native-ready、worker probe 或 release-consumed 原件，符合双目标 sealed-before-worker 故障边界。
- 原始 case-report 自身已有完整 originals、PASS 独立恢复与独立 reduction，且没有 recoveryError/reductionError；这是首次执行通过，没有使用后续 collection 来补救原失败。
- 原样调用生产 `readStopWitness` 验证固定 ready、checkpoint journal、注入记录及 original 快照；最终 journal 的 owner/guardian 全部核心身份与固定见证一致，原账户配置也一致，最终没有未登记启动意图。审查只读取归档元数据，未执行原生停止轮询。

证据：[独立判定](independent-review.json)、[源码绑定](source-binding-review.json)、[前置原件](prerequisite-originals-review.json)、[原件清单](archive-inventory.json)、[原始 ZIP](artifact.zip)、[UI 元数据原字节](artifact-list-metadata.json)。本轮审查未访问网络、执行原生故障、Keychain 或信号操作，K3 业务和发布资格保持 false。

原始 job UI 记录见 [步骤元数据](job-step-ui-metadata.json)：ARM job 成功，故障执行/恢复/收集/最终门禁四步均成功；整体运行仍在进行中，不能替代最终双目标/API 准入。
