# darwin-arm64 KF03 原始证据复核

候选：`a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491`。运行：[47321140860 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47321140860)。固定用例 `KF03-guardian-before-worker`，execution `77ebbf5a-9a1c-4735-96fc-551c1a8ddcc7`。

**本目标原始故障恢复证据复核通过，真实 ZIP 符合现有 K3 decoder 契约。** 本文件只授予目标用例恢复结论，整体运行最终状态和双目标 API job 准入另行审查。

- 原 artifact `15837119591`，1,032,470 字节，SHA-256 `424c4498630c1d35f191c9ba6e4dd19287c23891a16d13850607a142855d024c`；96 份条目保留原始字节。
- 原样调用生产 decoder，分别对 case-report 和 collection 独立 reduce，两次结果与原 reduction 完全一致。
- 411 份 source 声明逐项绑定候选 Git blob；隔离目录中的生产静态 import 闭包 40 模块使用候选 Git 原始字节，不受当前工作树改动影响。
- 前置 `47315651996` attempt 1 的归档 API 元数据及两个原 ZIP 与已独立保存的双 Mac 正常 K2a 原件一致，每目标 19 份文件。当前 job 的 A/B/D/A 正常 K2a 及独立恢复原件也通过。
- 只对已登记 guardian PID `79968`、start `1796384495250287` 发送一次 SIGKILL；动作前两次查询与最终复查身份一致，最终复查至信号约 9.158 ms，之后明确 absent。
- 三阶段六份身份记录完整，A/B/D 精确 cdhash partition 与封存身份一致。owner、guardian 及 20 个登记 actor 均 absent，20 个自有进程组没有存活匹配；账户配置恢复和私有 Keychain 缺失验证通过。
- 原故障 fixture 保持 `FAIL / GUARDIAN_LOST_BEFORE_SIDE_EFFECT`，probe 列表为空、worker 尚未启动；owner 消费固定 release 后受控失败，未进入下一项业务副作用。被终止 guardian 没有伪造 guardian.json，恢复前后原 fixture 字节相同，未被改写为成功。
- 原始 case-report 自身已有完整 originals、PASS 独立恢复与独立 reduction，且没有 recoveryError/reductionError；这是首次执行通过，没有使用后续 collection 来补救原失败。
- 原样调用生产 `readStopWitness` 验证固定 ready、checkpoint journal、注入记录及 original 快照；最终 journal 的 owner/guardian 全部核心身份与固定见证一致，原账户配置也一致，最终没有未登记启动意图。审查只读取归档元数据，未执行原生停止轮询。

证据：[独立判定](independent-review.json)、[源码绑定](source-binding-review.json)、[前置原件](prerequisite-originals-review.json)、[原件清单](archive-inventory.json)、[原始 ZIP](artifact.zip)、[UI 元数据原字节](artifact-list-metadata.json)。本轮审查未访问网络、执行原生故障、Keychain 或信号操作，K3 业务和发布资格保持 false。
