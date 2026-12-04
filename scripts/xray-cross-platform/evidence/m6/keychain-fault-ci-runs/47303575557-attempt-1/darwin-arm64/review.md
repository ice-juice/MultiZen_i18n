# darwin-arm64 KF01 原始证据复核

候选：`18a40a70170865096c4d5735cd8fc709a0aae033634449fc99e17f2dd823dbdd`。运行：[47303575557 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47303575557)。固定用例 `KF01-owner-after-seal`，execution `4cd64f6d-3387-4d40-8062-bfccfc763666`。

**本目标原始故障恢复证据复核通过，真实 ZIP 符合现有 K3 decoder 契约。** 最终 UI 显示整轮 Success、33 分 1 秒，两架构原始四个故障步骤全部成功；双目标恢复原件复核通过。完整 K3 准入仍需其余固定用例及认证 API 运行/任务/步骤验证。

- 原 artifact `15824774166`，1,026,610 字节，SHA-256 `c0e4e798337cba30e8e12be99d8373eaee13ceb085225c7f861b6e384a26c5cd`；96 份条目保留原始字节。
- 原样调用生产 decoder，分别对 case-report 和 collection 独立 reduce，两次结果与原 reduction 完全一致。
- 411 份 source 声明逐项绑定候选 Git blob；本地生产静态 import 闭包 40 模块匹配候选，换行表示差异明确记录。
- 前置 `47296148974` attempt 1 的归档 API 元数据及两个原 ZIP 与已独立保存的双 Mac 正常 K2a 原件一致，每目标 19 份文件。当前 job 的 A/B/D/A 正常 K2a 及独立恢复原件也通过。
- 只对已登记 owner PID `76003`、start `1796375979969695` 发送一次 SIGKILL；动作前两次查询与最终复查身份一致，最终复查至信号约 4.277 ms，之后明确 absent。
- 三阶段六份身份记录完整，A/B/D 精确 cdhash partition 与封存身份一致。owner、guardian 及 20 个登记 actor 均 absent，20 个自有进程组没有存活匹配；账户配置恢复和私有 Keychain 缺失验证通过。
- 原故障 fixture 保持 `RUNNING`、native gate `NOT_EXECUTED`；恢复前后原字节相同，未被改写为成功。
- 原始 case-report 自身已有完整 originals、PASS 独立恢复与独立 reduction，且没有 recoveryError/reductionError；这是首次执行通过，没有使用后续 collection 来补救原失败。
- 原样调用生产 `readStopWitness` 验证固定 ready、checkpoint journal、注入记录及 original 快照；最终 journal 的 owner/guardian 全部核心身份与固定见证一致，原账户配置也一致，最终没有未登记启动意图。审查只读取归档元数据，未执行原生停止轮询。

证据：[独立判定](independent-review.json)、[源码绑定](source-binding-review.json)、[前置原件](prerequisite-originals-review.json)、[原件清单](archive-inventory.json)、[原始 ZIP](artifact.zip)、[UI 元数据原字节](artifact-list-metadata.json)。本轮审查未访问网络、执行原生故障、Keychain 或信号操作，K3 业务和发布资格保持 false。
