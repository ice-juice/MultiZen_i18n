# KF01 双目标原始证据复核：47303575557

候选：`18a40a70170865096c4d5735cd8fc709a0aae033634449fc99e17f2dd823dbdd`，前置正常 K2a：`47296148974`。运行：[47303575557 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47303575557)，最终 **Success，33 分 1 秒**。

**ARM 与 Intel 的原始 KF01 执行均首次通过，可继续同候选 KF02–04 验证。** 两份原 case-report 自身已有完整 originals、PASS 独立恢复和独立 reduction，无 control/recovery/reduction 错误，均不是后续收集补救原失败。

| 原 UI 步骤 | ARM | Intel |
| --- | --- | --- |
| 执行故障 | success，49 秒 | success，2 分 7 秒 |
| 独立恢复 | success，31 秒 | success，1 分 21 秒 |
| 独立收集/重算 | success，0 秒 | success，1 秒 |
| 最终故障门禁 | success，0 秒 | success，0 秒 |

两个原 ZIP 摘要匹配最终 UI 元数据，192 份原始条目逐字节保留。每目标 411 项源文件均绑定该完整候选，两个 source map 相同；实际执行的 40 模块生产 import 闭包匹配。前置正常 K2a 的两个 ZIP、各 19 份原件及归档 API 绑定一致，当前 job 正常 A/B/D/A 和独立恢复也通过。

固定 ready 与 checkpoint journal 通过生产 `readStopWitness` 校验；最终 journal 的 owner/guardian 核心身份、原账户配置与固定见证相同，无未登记启动意图。每目标只有一次已登记 owner SIGKILL；owner、guardian 和 20 个登记 actor 均 absent，20 个所属进程组没有存活匹配，账户恢复与私有 Keychain 缺失检查通过。原 fixture 保留 `RUNNING` 和原字节。

证据：[双目标判定](review.json)、[最终 UI 元数据原字节](final-artifact-list-metadata.json)、[ARM 复核](darwin-arm64/review.md)、[Intel 复核](darwin-x64/review.md)。

本轮只确认 KF01 原始恢复证据；KF02、KF03、KF04 及认证 API run/job/step 准入仍须独立完成，K3 业务与发布资格保持 false。旧候选的 FAIL/UNKNOWN 不被改写。本次审查未发起网络查询或重新执行原生故障、恢复、Keychain、信号操作。
