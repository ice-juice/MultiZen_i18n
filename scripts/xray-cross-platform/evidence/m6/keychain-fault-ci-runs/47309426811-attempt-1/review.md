# KF03 两架构原始恢复证据复核

候选 `18a40a70170865096c4d5735cd8fc709a0aae033634449fc99e17f2dd823dbdd`，[run 47309426811](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47309426811)，attempt 1。固定用例为 `KF03-guardian-before-worker`，正常双架构 K2a 前置为 `47296148974` attempt 1。主任务提供的最终登录页面记录为 **Success、35 分 9 秒**，原始页面摘要及两个 job 的步骤图标记录分别保留。

**两架构首次 KF03 原始恢复证据均独立复核通过。** 两份 ZIP 各 96 个条目，共 192 份原始 JSON/XML plist/嵌套 K2a 元数据 ZIP 保持原字节。直接调用候选生产 decoder；原 case-report 与 collection 分别经生产 reducer 重算，两次结果都与原 reduction 及内嵌结果一致。首次 case 自身已有完整 originals、恢复和 reduction，没有依赖后续 collection 改写早期失败。

| 项目 | darwin-arm64 | darwin-x64 |
| --- | --- | --- |
| Artifact ID | 15829123453 | 15830151962 |
| ZIP 字节数 | 1030027 | 1029834 |
| ZIP SHA256 | `52da54a2ef07b3e9f92cbc68c002ceb1171df5d075803e20e1b09f6f8407b1cd` | `019cb8b4655ddd0052666778f51d3774c2d2126a761a77ff27d48354bee4b490` |
| 唯一受击 actor | guardian PID 84203 | guardian PID 4351 |
| 最终身份查询至 SIGKILL | 约 5.911 ms | 约 9.152 ms |
| 登记 actor / 自有进程组回收 | 20 / 20 | 20 / 20 |
| 原生 job | 144960722565，18m42s | 144960722547，34m59s |

每目标 411 项声明源码逐项绑定精确候选 Git blob，两目标源码映射一致；实际执行的静态 import 闭包各 40 个模块也绑定该候选。ARM 复核时共享工作区模块仍与候选匹配；后续 KF02 修复改变了共享模块，因此 Intel 改用隔离保存的 `18a40a7` 原始 Git blob，不使用新验证器审旧证据。隔离源码与包入口共 42 个文件的摘要见 [frozen-code-binding.json](frozen-code-binding.json)，审查后再次核对一致；未执行 artifact 中的代码。

前置两份 K2a ZIP 与已独立保留的 `47296148974` 双架构原件逐字节相同，每份 19 个成员；归档中的 run/attempt/SHA、artifact ID/digest 和 proof 摘要由候选 decoder/reducer 复算。本 job 的 A/B/D/A 正常访问检查与独立恢复也分别通过。

KF03 只向已登记 guardian 发送一次 SIGKILL，前两次查询和最终动作前查询的完整身份一致，之后明确 absent。owner 消费绑定的 release 后以 `FAIL / GUARDIAN_LOST_BEFORE_SIDE_EFFECT` 受控结束；两目标 probe 列表均为空，workerNativeReady=false，没有进入下一个业务副作用，也没有伪造被终止 guardian 的 guardian.json。故障 fixture 的 FAIL 原字节在恢复前后保持相同，不被升级为正常门禁 PASS。

固定停止见证只读取 ready、checkpoint journal、注入记录和原账户快照；最终 journal 的 owner/guardian 核心身份及原配置与见证一致，最终没有 pending 启动意图。三阶段六份创建身份记录与私有 Keychain 最新身份一致；独立恢复确认 owner、guardian、所有登记 actor 均 absent，自有进程组没有残留匹配，原账户配置恢复且私有 Keychain 已不存在。

两目标正常检查、故障执行、独立恢复、采集和最终门禁的页面步骤图标均显示成功，原始页面中的 annotation 文案也原样保留。页面成功不替代原件复算；本轮没有重新请求 Actions API，后续 K3 intake 仍须验证当时的完整 run/job/step API 和同源前置。K3 业务、发布、其它固定故障及额外 write-intent/API 窗口均未由本复核授予通过。

证据：[汇总 JSON](review.json)、[最终页面原文](final-artifact-list-metadata.json)、[ARM 原件复核](darwin-arm64/review.md)、[Intel 原件复核](darwin-x64/review.md)、[ARM 步骤页面](darwin-arm64/job-steps-ui.json)、[Intel 步骤页面](darwin-x64/job-steps-ui.json)。本次仅离线读取归档和候选源码，没有执行 Keychain、原生进程、信号、CI 或网络动作。
