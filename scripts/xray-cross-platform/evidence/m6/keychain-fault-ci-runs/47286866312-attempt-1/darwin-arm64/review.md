# darwin-arm64 KF01 原始证据复核

候选：`7fa3e1fb53b0dbec708087fc891b9b827ee82dd886a237899475ef494e432e8e`。运行：[47286866312 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47286866312)。固定用例 `KF01-owner-after-seal`，execution `b8d84a02-954d-4b98-a514-2b0d4ba07427`。

**本目标原始故障恢复证据复核通过，真实 ZIP 符合现有 K3 decoder 契约。** 本文件只授予 ARM 目标用例恢复结论。最终整体运行为 Failure、35 分 1 秒；Intel 原执行为 FAIL_RECOVERY_UNKNOWN，后续恢复/收集通过不能补救原执行资格，整个 KF01 run 与 K3 准入均保持 false。

- 原 artifact `15819385612`，1,028,201 字节，SHA-256 `e3c177a66b6786d8c7d0d5d67a154efad221d063cfe08d51b5726edb1d67d08b`；96 份条目保留原始字节。
- 原样调用生产 decoder，分别对 case-report 和 collection 独立 reduce，两次结果与原 reduction 完全一致。
- 411 份 source 声明逐项绑定候选 Git blob；本地生产静态 import 闭包 39 模块匹配候选，换行表示差异明确记录。
- 前置 `47282665988` attempt 1 的归档 API 元数据及两个原 ZIP 与已独立保存的双 Mac 正常 K2a 原件一致，每目标 19 份文件。当前 job 的 A/B/D/A 正常 K2a 及独立恢复原件也通过。
- 只对已登记 owner PID `80517`、start `1796369060371416` 发送一次 SIGKILL；动作前两次查询与最终复查身份一致，最终复查至信号约 4.909 ms，之后明确 absent。
- 三阶段六份身份记录完整，A/B/D 精确 cdhash partition 与封存身份一致。owner、guardian 及 20 个登记 actor 均 absent，20 个自有进程组没有存活匹配；账户配置恢复和私有 Keychain 缺失验证通过。
- 原故障 fixture 保持 `RUNNING`、native gate `NOT_EXECUTED`；恢复前后原字节相同，未被改写为成功。

证据：[独立判定](independent-review.json)、[源码绑定](source-binding-review.json)、[前置原件](prerequisite-originals-review.json)、[原件清单](archive-inventory.json)、[原始 ZIP](artifact.zip)、[UI 元数据原字节](artifact-list-metadata.json)。本轮审查未访问网络、执行原生故障、Keychain 或信号操作，K3 业务和发布资格保持 false。
