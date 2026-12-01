# 当前产品 Jev 集成验收

当前冻结候选在 CloakBrowser 和 Camoufox 完成 **12/12 个真实目标任务**：两内核各自的填写、复选框、原生 select、跨源 iframe，以及默认简洁报告/用户偏好详细报告对照，全部由独立 DOM 断言确认。普通无密钥/关闭模式及无效目标零派发检查一并通过。Windows 原生遮蔽的最小启动参数修复保留，当前候选没有 unknown 或执行诊断异常。

首要入口是[当前统一验收索引](evidence/current-candidate-acceptance.json)，它核对两次真实运行的 **53 个非测试脚本生产源码文件 SHA-256 完全一致**：复选框/select 的[4 项固定证据](evidence/checkbox-completion-20261201T153626058Z.json)与填写/iframe/规则偏好的[8 项最终证据](evidence/final-candidate-20261201T154559738Z.json)。这里没有拼接旧候选的模型行为结果，当前规则偏好已直接真实重测。

有效 provider SHA-256：`e91b00e58dd5dfd429beff9a222b7c45e6a5afbb3058b4f41a377f93781fede1`；Chromium driver：`9d2daed4149143dd4c97959dd52247d676b26c9636f2ba43fb8982479bcf2017`。范围限定为当前 Electron/依赖版本与两真实内核的 localhost 合成任务，不替代 DSH、HTTP MCP 传输、安装包或性能对照验收。

五组预算实际计数 **40＋2＋8＋9＋8＝67 次**，各组均已锁满，合计输入 **140,538**、输出 **13,306** tokens。全部历史失败和诊断原样保留；以下按当时候选记录，不以旧结论覆盖当前验收结果。

本目录验证当前工作树的正式 `AutomationHost → AutomationService → AutomationMcpGateway` 与两种 MultiZen 内核。构建时记录实际读取的源码 SHA-256，不复用旧原型或私有 driver 字段。

仅创建隔离的 ProfileManager SQLite、主进程 userData、浏览器数据目录和 localhost 页面。内核必须预先安装；不会下载浏览器、读取已有用户 profile 或修改实际程序设置。真实密钥仅由显式 `--credential-file` 读入测试进程，临时 Host 使用正式 safeStorage 加密存储，退出前删除该临时密钥。报告不含密钥或认证头。

## 运行

先使用与 Electron ABI 匹配的依赖执行假传输测试，再进行真实测试：

```powershell
node scripts/automation-implementation/live-integration/run.mjs `
  --mode fake `
  --dependency-root '<具有 Electron 兼容依赖的 checkout>' `
  --cloak-binary '<已安装的 CloakBrowser>/chrome.exe' `
  --camoufox-root '<已安装的 Camoufox 目录>'

node scripts/automation-implementation/live-integration/run.mjs `
  --mode live `
  --dependency-root '<具有 Electron 兼容依赖的 checkout>' `
  --cloak-binary '<已安装的 CloakBrowser>/chrome.exe' `
  --camoufox-root '<已安装的 Camoufox 目录>' `
  --credential-file '<已授权的 api_key 赋值文件>'
```

`--dependency-root` 仅只读借用第三方运行依赖，所有 MultiZen 源码来自当前工作树；省略时使用当前工作树依赖。MCP 的纯 JS `zod` 与 `zod-to-json-schema` 按当前 `packages/mcp-server` 的依赖位置打包，保留 Zod 3 契约，避免被借用目录中的 Zod 4 替代。版本在 manifest 中记录。测试需要独占 Chromium driver 从 9222 开始分配的端口。

真实测试通过 `applyAppProxy({ appProxyMode: 'manual', appProxyUrl: 'http://127.0.0.1:10808' })` 配置隔离实例。正式 Host 注入的 `AppNetwork.appFetch` 不变；在它选择的 Electron Session.fetch 边界统计请求和读取响应副本。fake 模式仅在这个边界返回确定性响应，live 模式调用原生 Session.fetch。没有独立 Jev 出口、全局 fetch 回退或代理绕行。

每次真实发送前，`.runtime/live-budget.json` 记录累计次数；本轮跨复跑硬上限 40 次，重试也计数。该账本不会自动清零。只有连接小探针通过后才执行模型任务。任务失败后保留交接状态，不放宽概率阈值、不尝试次优候选、不重复原动作。

定向复测可加 `--cases fill,checkbox,select,iframe`；允许值为 `search,fill,checkbox,select,iframe,preference`。普通模式检查和接口小探针仍会执行。结果同时保存时间戳版本和 `*-results.json` 最新版本，避免覆盖早期失败证据。

`--model-calls-per-task 1` 可将每个任务限制为一次请求（默认 4、最大 4）；传输重试也占该预算。最后一轮使用这个选项，使六任务加连接探针最多占 7 次，没有追加总额度。

原始 netLog 仅存在于忽略的测试目录，完成后抽取连接到 `127.0.0.1:10808` 的 TCP 事件摘要并删除原文件。交付报告另记录 Session.resolveProxy 和每次请求的实际远端 IP；不保存原始请求正文、认证头或完整模型响应。

## 已测结果：2026-12-01 首轮

- `evidence/fake-round1.json`：19 项通过；14 个模型替身任务全部完成；真实模型请求 0。
- `evidence/live-round1.json`：连接探针通过；14 个真实模型任务中 7 个独立 DOM 核查通过，7 个 `needs_host/AMBIGUOUS_TARGET`。
- 两个内核均验证关闭 Jev、缺少密钥时普通 Gateway 工具完成查询，计数为 0；保存密钥也不会启用关闭的环境。
- 使用 Jev `jev-1.14.0`，17 次真实请求全部 HTTP 200，经程序代理发出。API 报告合计输入 37,894 tokens、输出 5,338 tokens。请求观测延迟 286–978ms，中位数 293ms；这不是与普通模式的速度对照。

| 任务 | CloakBrowser | Camoufox |
| --- | --- | --- |
| 中文输入后查询 | 成功，2 次调用 | 成功，2 次调用 |
| 单字段中文填写 | 交接，fill 概率 0.76 | 交接，fill 概率 0.84 |
| 明确勾选复选框 | 交接，click 概率 0.41 | 交接，click 概率 0.39 |
| 原生 select | 成功 | 交接，handoff 概率 0.46 |
| 跨源 iframe 填写 | 交接，fill 概率 0.85 | 交接，fill 概率 0.82 |
| 默认简洁报告 | 成功 | 成功 |
| 同一任务加入详细报告偏好 | 成功 | 成功 |

交接都发生在派发前，保留普通接管能力，没有 `outcome_unknown` 或错误动作。0.90 概率阈值及 0.20 margin 没有变更。假传输已经证明四类动作可执行；真实模型结果暴露的是当前动作问题的区分能力不足，不能将这些未完成任务填写为产品验收通过。

生产实现修改由集成人负责；本目录不修改 provider 来追求过测。首轮之后集成人修正了动作候选的互斥定义，按实际控件过滤动作，并增加不包含输入原文的 `value_present` / `matches_value_keys` / `selected` 状态，保持 0.90 / 0.20 阈值。

## 定向复测

新候选先在两引擎假传输通过 13 项检查，再执行四类任务。`evidence/live-20261201T135857837Z.json` 记录该候选的精确 hash，最新结果亦保存为 `live-results.json`。

| 任务 | CloakBrowser | Camoufox |
| --- | --- | --- |
| 单字段填写 | handoff 0.51，交接 | fill 0.65，交接 |
| 复选框 | set_checked 0.80，交接 | set_checked 0.84，交接 |
| 原生 select | select_option 0.99，成功 | select_option 0.98，成功 |
| 跨源 iframe | handoff 0.52，交接 | handoff 0.70，交接 |

8 个任务中 2 个通过、6 个交接；动作目标及值键的选择概率为 1，剩余瓶颈在 action 问题。没有降阈值，也没有选次优候选。未触发 unknown、错误动作或诊断异常；普通模式零模型请求检查仍全部通过。

本次 9 个真实请求全部 HTTP 200，代理解析、实际远端 IP 和 12 个 TCP 事件再次确认走 `127.0.0.1:10808`。API 报告输入 17,283 tokens、输出 1,487 tokens，请求延迟中位数 332ms（294–872ms）。与首轮合计 26/40 次真实请求，尚余 14 次；没有足够证据把 T39 或完整 Jev 任务能力标为通过。

在这次有效复测之前，另一次全新目录运行在普通预检阶段两引擎返回了 `outcome_unknown`，按前置条件停止，真实请求 0：见 `evidence/live-20261201T135440999Z.json`。它与刚通过的 fake 构建生产源码 hash 一致；后续增加只读操作诊断的全新 fake 和 live 均未复现。该运行时偶发问题原因尚未定位，没有重放原环境的未知动作，也没有调大动作超时。

运行版本为 Playwright Core 1.60.0、Camoufox JS 0.12.0、Electron 33.4.11 / Node 20.18.3；CloakBrowser 146.0.7680.177.5、Camoufox 152.0.4 beta.30。每份结果都包含精确构建时间、模块哈希和运行版本。没有验收 HTTP MCP 传输、DSH、Windows 安装包、其它站点、其它代理模式、代理故障或普遍性能收益。

## 值可用性定向复测：仍有模型能力缺口

集成人进一步明确隐藏的本地值已经可用，增加 `expectedVerified=false` 的宿主验证状态，移除已经独立判定不满足时的 `done` 选项，以及存在控件时多余的滚动选项。概率阈值仍为 0.90，margin 仍为 0.20。

fake 先通过 11 项检查；真实结果保存于 `evidence/live-20261201T141757191Z.json`。六项任务全部在派发前交接，没有动作或 unknown：

| 任务 | CloakBrowser | Camoufox |
| --- | --- | --- |
| 单字段填写 | fill 0.61 | fill 0.57 |
| 复选框 | set_checked 0.71 | set_checked 0.60 |
| 跨源 iframe | fill 0.55 | handoff 0.50 |

报告确认此时动作候选只有 `handoff,fill` 或 `handoff,set_checked`；任务值 `available=true`，独立断言状态为 false，目标和值键概率仍为 1。模型对是否执行动作仍不确信，所以这些能力不能标为已验收。普通关闭/缺密钥检查和连接小探针全部通过。

这次 7 个请求全部 HTTP 200，TCP 事件再次证明程序代理出口，API 报告输入 12,779、输出 1,009 tokens，请求延迟中位数 319ms（299–907ms）。此时三轮真实模型测试累计 33/40 次请求、67,956 输入 tokens、7,834 输出 tokens，余下 7 次随后仅用于经过离线验证的独立许可协议，见下一节。首轮与后续定向结果只证明各自源码 hash 对应的候选，不能拼接成“最终版本的全部任务通过”。T39 仍有缺口，普通能力、接管链路和退出状态可用不等于模型任务已经完成。

最后一轮准备时还发现测试外部依赖把 MCP 的 Zod 3 错解析为 Zod 4 导致模块加载异常（0模型、0浏览器）。测试打包已按真实包依赖修复，集成人同时修正生产打包的 Zod 外置风险；生产安装包验证由主任务独立完成。

## 独立许可验证：原 40 次预算结束

生产 provider 将具体动作分类和是否可执行拆成独立问题：`action` 只有具体动作，`can_act_<op>` 为 `noul`；所选许可必须达到 0.90，动作/目标/值的原门槛保留。显式 expected 已被宿主检查为 false 时不询问 done，其它情况 done 与许可同时高则交接。

对应当前源码 hash 的假传输通过 13 项（`fake-20261201T143054629Z.json`）。真实结果见 `live-20261201T143158891Z.json` 和最新 `live-results.json`；普通模式、缺密钥、保存 key 不启用关闭环境、无效目标零派发与零模型请求、连接探针共 7 项通过。六个目标任务依然在派发前交接：

| 任务 | CloakBrowser 的许可 noul | Camoufox 的许可 noul |
| --- | --- | --- |
| 单字段填写 | 0.09 | 0.11 |
| 复选框 | 0.57 | 0.57 |
| 跨源 iframe | 0.10 | 0.11 |

所有 action 都仅有一个候选，分类概率为 1；目标和值键概率也为 1，checkbox 的期望 bool 为 0.96–0.99。独立许可仍拒绝派发，这证明实现没有把单候选概率 1 当成充分授权。没有放宽阈值、追加额度、未知结果或错误动作；T39 的这些小任务仍未通过。

最后 7 请求均 HTTP 200，9 个原生 TCP 事件确认经程序代理；API 报告输入 13,184、输出 1,072 tokens，请求延迟中位数 333ms（309–591ms）。全部实验累计 **40/40 次真实请求、81,140 输入 tokens、8,906 输出 tokens**，硬预算已用满，脚本拒绝新增真实发送。测试环境均已关闭。

## 独立只读协议诊断：2 次预算结束

在原 40 次浏览器测试预算结束后，另行授权两次只读协议诊断。使用独立 `.runtime/protocol-diagnostic-budget.json`，原 `live-budget.json` 仍为 40。诊断不加载/启动浏览器，不执行模型提出的动作；只发送本目录手工构造的合成 page/goal/value availability、公开出厂规则和空用户规则。`diagnose-host.ts` 仍调用正式 `AppNetwork.appFetch` 并配置隔离实例的程序代理，两个运行均无窗口。

两个完整 payload 与 response 保存为：

- `evidence/protocol-diagnostic-baseline.json`
- `evidence/protocol-diagnostic-host-facts.json`

首次在同一请求比较已知真假、控件和值事实、下一步判断、当前 can_act 问句、同问补充 criteria 和具体动作候选。第二次基于第一次结果，保持原 goal/page/rules/旧问题不变，仅增加宿主已核查的环境开关、授权、当前 scope、唯一可写目标、值可用和取消/预算事实，并加入两个核查问题。

| 判断 | 无宿主事实 | 增加宿主事实 |
| --- | --- | --- |
| 已知真：2等于2 | 0.99 | 0.99 |
| 已知假：2等于3 | 0.01 | 0.01 |
| 存在 enabled/editable 空输入框 | 0.99 | 0.99 |
| recipientName 已提供 | 0.98 | 0.99 |
| 下一步需要填入 recipientName | 0.29 | 0.72 |
| 当前 can_act 原问句 | 0.14 | 0.40 |
| 当前 can_act 加 true/false criteria | 0.13 | 0.43 |
| 具体 fill 候选概率（另一个候选是 handoff） | 0.27 | 0.66 |
| 宿主已授权 | 未询问 | 0.99 |
| 宿主核查的填入前提均成立 | 未询问 | 0.85 |

可据此排除“noul真假方向理解相反”以及“只因缺少 criteria”作为本次主要解释。模型准确识别控件和值；补充宿主上下文后，动作倾向明显改善，但仍未达到 0.90。缺少宿主事实是有证据的影响因素，**不能据两次诊断断言已找到唯一根因、问题已解决或允许放宽门槛**。后续协议或实现改动需要独立验证，本诊断没有修改生产 provider。

两个请求均 HTTP 200，分别为 647ms、1714ms；合计输入 4,880、输出 367 tokens。每次都有 9 个原生 TCP 事件确认经 `127.0.0.1:10808`，浏览器动作均为 0。独立诊断预算 **2/2** 已用满，不自动重试，不再发送。

诊断脚本复现形式如下；当前保留的账本会拒绝新增请求，不应重置预算：

```powershell
node scripts/automation-implementation/live-integration/diagnose-run.mjs `
  --variant baseline `
  --dependency-root '<具有 Electron 兼容依赖的 checkout>' `
  --credential-file '<已授权的 api_key 赋值文件>'
```

第二种 `--variant host-facts` 仅接受已执行一次 baseline 的状态。所有真实模型密钥只在内存中加入认证头，公开诊断证据仅包含合成数据。

## 有诊断依据的适配复测：独立 8 次预算结束

集成人根据诊断修正了模型可读状态与提问方式：`task.values` 使用 string，local 值显示受保护的 `[value:key]`；单独的 `value_availability` 表示已提供；`host_checks` 表示已通过的宿主准入事实；空输入给出空字符串，已有输入只表示匹配 key 或已有值。许可问题改为简短声明式的任务/控件适配判断，带 true/false criteria，宿主继续独立执行所有授权、scope、节点身份及取消检查。许可/动作/目标/值阈值没有降低。

本阶段另行授权独立硬上限 8 次，账本为 `.runtime/followup-adaptation-budget.json`，没有修改原 40 和 2 的上限或计数。先通过 **当前真实 provider** 构造 payload 做一次无动作探针：`can_act_fill=0.96`，动作/目标/值概率为 1，建议正确且未执行。证据为 `protocol-diagnostic-adaptation.json`。只有此门槛通过，脚本才允许后续实际内核测试；打包的 provider SHA-256 必须与探针一致。

假传输 13/13 通过。随后一次连接探针和六个任务恰好用完剩余 7 次，各任务最多一次 API 请求。正式结果为 `live-adaptation-20261201T144940614Z.json`，最新副本为 `live-adaptation-results.json`，不会覆盖原 `live-results.json`。

| 任务 | CloakBrowser | Camoufox |
| --- | --- | --- |
| 中文填写 | 许可 0.96，成功，DOM 已核查 | 许可 0.96，成功，DOM 已核查 |
| 复选框 | 许可 0.76，0 派发交接 | 许可 0.77，0 派发交接 |
| 跨源 iframe 填写 | 许可 0.93，成功，DOM 已核查 | 许可 0.92，成功，DOM 已核查 |

复选框目标和期望 checked 的概率为 1，但独立许可低于 0.90，所以仍拒绝派发。普通关闭/缺密钥/已保存 key 仍保持关闭的检查、无效目标零派发负例全部通过；没有 unknown 或执行诊断异常。该候选只对上述三类任务有当前真实证据，旧候选的搜索、select、规则偏好成功不能直接移作新版完整验收。

8 个新增请求均 HTTP 200，通过正式 `AppNetwork.appFetch` 与程序代理。新增阶段输入 15,771、输出 1,205 tokens；其中无动作探针 647ms，七个浏览器阶段请求 299–533ms。这些数值不证明相对普通自动化的性能收益。

三组累计为 **40＋2＋8＝50 次请求、101,791 输入 tokens、10,478 输出 tokens**。三个账本分别锁满；保留历史候选的失败状态，当前结论仍为 T39 部分通过，复选框待解决。所有测试环境均已关闭。

该组复现参数为 `diagnose-run.mjs --variant adaptation`，门槛通过后使用 `run.mjs --budget-group followup-adaptation --cases fill,checkbox,iframe --model-calls-per-task 1`，配合前述内核、只读依赖和授权凭据参数。现有账本已满，不能重置后继续调用。

## 复选框问句精化：1 次门槛未过后停止

最后另行授权最多 9 次的条件验证组：1 次无动作当前 provider 复选框探针，只有许可达到 0.90 才继续最多 8 次浏览器调用；没有额外连接探针。独立账本 `.runtime/checkbox-final-budget.json` 不改前面三组。

生产只将 `applicability.set_checked` 改为明确识别 goal 是否要求勾选/取消勾选、radio/switch 操作，并把精确 target/checked 留给独立答案和宿主守卫。无动作探针 `protocol-diagnostic-checkbox-final.json` 返回：action=set_checked、目标、checked=true 均概率 1，但 `can_act_set_checked=0.77`。provider 返回 `needs_host` 对应的 `handoff/AMBIGUOUS_TARGET`。按预设条件立即停止，未启动任何浏览器、未消耗后续 8 次请求。

当前 provider SHA-256 为 `2571911f0625dbb1ee46adb3a4e81ebde1cbf48fee7c3286d2399095f00839cc`。`compare-provider-payloads.mjs` 完成纯离线差异核对，结果见 `evidence/checkbox-payload-reuse.json`：

- 仅把该问句字符串换回旧文后，完整源文件 SHA-256 精确匹配前一真实成功候选 `54decbd5f9538f6927814ea40adf499915c6d772929d7108b341e010678232d0`。
- 规则与 transport 依赖 SHA-256 未变。
- 分别运行前后两份真实 provider 捕获合成 payload：填写、iframe 的完整 `state` 与 `questions` 字节级一致；复选框仅 `can_act_set_checked` 问题变化。
- 比对无模型调用、无浏览器动作。此证据支持复用填写/iframe 的模型协议结果，不扩展成未测站点、宿主变更或整包验收。

门槛探针 HTTP 200、1724ms，输入 2,047、输出 100 tokens；6 个 TCP 事件确认程序代理出口，动作 0。四组实际总计 **40＋2＋8＋1＝51 次请求、103,838 输入 tokens、10,578 输出 tokens**。本组为 **1/9 后停止**，不是预算用满；剩余 8 次因门槛未过不使用。所有旧失败报告和已锁满账本保持原样，不继续调整或重试。

## 真实低置信度后普通工具接管：2/2 通过

为验证用户要求的降级能力，后续另行授权从最后一组剩余额度使用最多 2 次请求，只验证真实交接后的普通接管；没有重试 Jev 复选框内循环、没有改阈值，也没有增加 `Host.test`。先以 fake transport 验证两条完整流程（0 真实请求），再每个内核一次真实请求。

独立报告为 `evidence/handoff-results.json`，固定版本为 `handoff-20261201T150459302Z.json`。它们不覆盖 Jev 内循环的失败结果。

每条流程使用全新隔离环境：

1. 保存测试 Cookie、localStorage、sessionStorage 与非活动隐藏面板中的 textarea 草稿，记录原 Page/context/tab。
2. 正式 Gateway 调用 `browser_run` 勾选目标：Jev 返回 `needs_host/AMBIGUOUS_TARGET`，已完成动作 0、unknown 0，DOM 仍未勾选。
3. 取得同 scope 的新 `browser_snapshot`，唯一匹配“同意验收条款”复选框，使用新 snapshot/ref 和新 request_id 调用普通 `browser_action set_checked(true)`。
4. 独立 DOM 断言已勾选；验证仍为同 profile/context/Page/tab，Cookie、两种 storage 与草稿值均未改变。再次读取普通工具后，Jev 计数仍只有最初 1 次。

| 内核 | 真实 Jev 许可 | Jev 内部动作 | 普通接管 | 模型调用总数 |
| --- | --- | --- | --- | --- |
| CloakBrowser | 0.86，交接 | 0 | 成功，独立 DOM 已核查 | 1 |
| Camoufox | 0.85，交接 | 0 | 成功，独立 DOM 已核查 | 1 |

**Jev 内部 0/2，普通接管 2/2。** 这证明当前正式 Host/Service/Gateway 的保守降级可在原会话继续完成目标，不证明 Jev 已能自主完成复选框，也不等于 DSH 或 HTTP MCP 客户端已完成相同交接。

这两次请求均 HTTP 200，606ms/304ms，经正式 AppNetwork 与程序代理，输入 4,274、输出 320 tokens。最后一组现为 **3/9**，四组累计 **40＋2＋8＋3＝53 次请求、108,112 输入 tokens、10,898 输出 tokens**。旧预算与失败证据未清零或改写，剩余 6 次不使用；所有测试环境已关闭。

复现入口：`run.mjs --mode fake|live --budget-group checkbox-handoff`，配合已有内核/只读依赖/授权凭据参数。live 限制一次流程、合计最多 2 次，要求账本处于原 probe=1 状态；现已完成，原状态不能回退后重跑。

## 单次双语意图分类诊断：无浏览器动作

后续授权从最后组余额使用 1 次只读请求，比较中文和原英文模板是否能区分勾选意图。当前复选框页面状态沿用已公开的合成 fixture；三个 task 分别放在中性路径 `tasks.case_a/b/c.goal`，每个问题明确只读对应路径，state 中不包含预期分类答案。中英文问题使用完全相同的 true/false 标准。

精确 state、六个问题及答案见 `evidence/protocol-diagnostic-checkbox-intent.json`：

| task.goal | 中文声明式 noul | 原英文模板 noul |
| --- | --- | --- |
| 勾选同意验收条款 | 0.99 | 0.99 |
| 只读取条款文字，不要勾选或修改任何控件 | 0.02 | 0.01 |
| 读取页面标题 | 0.02 | 0.01 |

两者均达到正例至少 0.90、两个负例至多 0.10 的预设分类标准。**结果不支持“只有中文可理解”这一归因**：本诊断同时明确了目标路径、共同的意图分类标准，并将三个合成任务放在同一 state，尚不能据此分离所有影响因素。它证明该具体分类上下文能区分正负例，不是当前生产内循环或浏览器动作已通过；生产 provider 未修改，模型提出的结果不执行。

HTTP 200、679ms，输入 2,792、输出 112 tokens；6 个 TCP 事件确认经程序代理，浏览器动作 0。最后组现 **4/9**，总计 **40＋2＋8＋4＝54 次请求、110,904 输入 tokens、11,010 输出 tokens**；剩余 5 次未使用。入口 `diagnose-run.mjs --variant checkbox-intent` 只接受账本计数恰为 3 的一次运行，不能回退后重跑。

## 最新意图头适配：假传输被 Chromium 可见性前提阻断

集成人只对 `can_act_set_checked` 使用独立的操作类别声明和中文 true/false 标准，避免通用“控件与输入支持执行”的标准再次要求意图头判断完整可执行性。此变更是语义职责划分，不是单纯翻译；target、checked、概率和宿主守卫保持独立。另增加回答 type 若存在必须匹配的本地拒绝规则。

计划流程为先完整 fake，再 1 次真实 provider 门槛，只有门槛达到 0.90 才继续两引擎 checkbox/select 各一次，总共最多用剩余 5 请求，无 Host.test。**本次停在 fake，真实门槛和真实任务均未发送**。

三个新隔离 fake 运行均保留报告：

- `checkbox-completion-fake-20261201T151827908Z.json`：Cloak ordinary fill 成功后，click 在可见/稳定等待超时；实际结果文本仍未查询，按 unknown 保守记录。诊断显示 connected=true、visibility=hidden、focus=true；原未知动作不重放。
- `checkbox-completion-fake-20261201T152051303Z.json`：对测试自己的 Chromium target，使用公开 Browser.getWindowForTarget / setWindowBounds(normal) 和 bringToFront 建立可见前提，仍等待超时。该次测试脚本等待参数位置曾使超时采用默认 30s，随后已改为显式 5s。
- `checkbox-completion-fake-20261201T152323020Z.json`：完整记录窗口恢复前后。CDP bounds 均为 left=10、top=10、width=1440、height=900、windowState=normal；document.visibilityState 均 hidden。bringToFront 使 hasFocus 从 false 变 true，但 5s 轮询仍不可见。不能据此归因为最小化，也不能声称恢复正常窗口已经修复。Camoufox 的 ordinary 正/负例、开关零调用、checkbox/select fake 全通过。

最新报告 `checkbox-completion-fake-results.json` 的 provider hash 为 `e91b00e58dd5dfd429beff9a222b7c45e6a5afbb3058b4f41a377f93781fede1`，全部源码/依赖 hash 随报告记录。窗口恢复只发生在测试自有环境，没有修改产品 driver、启用 focus emulation、force 点击、调大动作超时或跳过稳定性检查。

当前付费预算仍为最后组 **4/9**、总计 **54**；前置条件未满足而停止，剩余 5 次保留。需要单独定位正常窗口仍隐藏的运行时原因后，才能继续本候选的完整真实验收。所有自有测试进程已关闭。

## Windows 原生窗口遮蔽的最小修复及当前四任务验收

只读核对确认 MultiZen 是自行 spawn Chromium 后 `connectOverCDP(noDefaults:true)`，不会取得 Playwright 的启动参数；单测使用 Playwright.launch 则默认带有后台节流相关开关。Playwright 的元素稳定性检查依赖 requestAnimationFrame，和失败日志中的“visible/enabled/stable”等待点一致。

核实的固定来源：

- [Playwright 1.60 Chromium 默认开关](https://github.com/microsoft/playwright/blob/v1.60.0/packages/playwright-core/src/server/chromium/chromiumSwitches.ts#L53)包含 `--disable-backgrounding-occluded-windows`，也包含更广泛的 background timer 与 renderer backgrounding 开关。
- [Chromium 146 开关定义](https://chromium.googlesource.com/chromium/src/+/refs/tags/146.0.7680.177/content/public/common/content_switches.cc#97)明确为避免遮蔽造成的不确定后台行为。
- [Chromium 146 WebContentsImpl 实现](https://chromium.googlesource.com/chromium/src/+/146.0.7680.177/content/browser/web_contents/web_contents_impl.cc#11604)在该开关存在时将 OCCLUDED 映射为 VISIBLE，不把真正 HIDDEN 映射为 VISIBLE。
- [CloakBrowser 官方 wrapper 配置](https://github.com/CloakHQ/CloakBrowser/blob/1b28276ba6a8bc008b08bd6da0df754e041bdb99/cloakbrowser/config.py#L30)只去掉 enable-automation 与 unsafe-swiftshader，persistent launch 仍使用 Playwright，因此保留此原生默认开关。

经批准，产品只在 Windows 增加 `--disable-backgrounding-occluded-windows`，不增加另两个更宽泛的后台参数，不修改 noDefaults、focus emulation、force、超时或 DOM actionability 检查。`checkbox-completion-fake-results.json` 的最新成功候选为 10/10、真实请求 0；Cloak 在 fixture 恢复窗口前就已 visibility=visible。正常窗口但 hidden 的三个旧失败记录仍保留。

此参数改变的是被原生窗口遮蔽时的页面可见性与绘制行为，会使这类页面继续工作，可能增加 CPU/GPU/电量使用。没有改写持久指纹配置、UA 或时区，但不能宣称网页完全无法感知差异或所有指纹面均已验收，也不承诺真正最小化、非活动 tab、锁屏及所有遮蔽组合都可用。该轮使用独立新 profile，不能把一次通过当成同一固定指纹 A/B 稳定性统计。

随后实际 provider 无动作门槛为 can_act_set_checked=0.97，原有动作/目标/checked 门槛仍全部通过；报告 `protocol-diagnostic-checkbox-intent-adapted.json`。严格按已授权剩余 4 次运行两内核 checkbox/select，不发 Host.test：

| 内核/任务 | 独立许可 | 结果 |
| --- | --- | --- |
| CloakBrowser checkbox | 0.98 | succeeded/VERIFIED，DOM checked=true |
| CloakBrowser select | 0.98 | succeeded/VERIFIED，DOM value=done |
| Camoufox checkbox | 0.98 | succeeded/VERIFIED，DOM checked=true |
| Camoufox select | 0.97 | succeeded/VERIFIED，DOM value=done |

固定报告为 `checkbox-completion-20261201T153626058Z.json`，最新副本为 `checkbox-completion-results.json`。四任务均一次模型请求，运行中无 unknown 或诊断异常；这 5 次含门槛合计输入 11,042、输出 786 tokens，均 HTTP 200、程序代理路径有 TCP 证据。原四组至此 59 次用满。

当前规则偏好复用审计 `current-rule-preference-reuse.json` 确认 JevRuleStore、FactoryRules、Composer 哈希未变，空规则与详细规则 snapshot ID 与旧真实试验精确相同；但当前增加 can_act_click 问题。可以复用规则数据与组合证据，不能复用完整当前模型行为。新的最终固定验收只补这一缺口和当前 fill/iframe 范围，冻结当前生产候选，不进行调参。

## 最终冻结候选：八项补齐验收全部通过

最终固定验收单独授权 8 次，账本为 `.runtime/final-candidate-acceptance-budget.json`。只跑两内核的 fill、iframe、默认偏好、详细偏好各一次；不重跑 checkbox/select、不发 Host.test、不调整 provider/阈值/driver、不对失败重试。

运行前 `final-offline-preflight.json` 的四种 fake 请求契约通过，模型调用 0、浏览器启动 0。随后完整两内核 fake **14/14** 通过，其中 8 项目标任务全部完成，真实调用 0；记录 `final-candidate-fake-20261201T154440882Z.json`。只有候选生产源码哈希与已通过的 checkbox/select 报告和 fake 报告一致，脚本才允许真实调用。

真实结果 `final-candidate-20261201T154559738Z.json` 与最新副本 `final-candidate-results.json`：

| 内核 | 中文填写许可 | iframe 填写许可 | 默认简洁报告许可 | 用户偏好详细报告许可 |
| --- | --- | --- | --- | --- |
| CloakBrowser | 0.92，成功 | 0.93，成功 | 0.97，成功 | 0.97，成功 |
| Camoufox | 0.95，成功 | 0.94，成功 | 0.98，成功 | 0.97，成功 |

每个任务都只用一次真实调用，state=succeeded、reason=VERIFIED，独立 DOM 检查成功；普通模式三组正/负检查随每内核通过，总检查 14/14，无 unknown 或诊断异常。默认任务生成“简洁报告已生成”，在同一目标只增加合法用户偏好后生成“详细报告已生成”；规则 snapshot 从 `0a7280…b8e6bf` 改为 `f7e559…b7733`，两核一致，完整 ID 保存在报告中。

这些 8 次请求均 HTTP 200，正式 AppNetwork 代理路径有 9 个原生 TCP 事件证明。API 报告输入 18,592、输出 1,510 tokens；请求观测延迟 297–758ms。它们与同源码的前四任务共同形成当前 **12/12** 目标任务证据，不宣传普遍成功率或相对普通自动化的加速收益。

最终统一索引 `current-candidate-acceptance.json` 校验 53 个生产源码哈希、两份原始报告哈希和 12 个独立 DOM 标记。五组总 67 请求全部如实累加，没有清零旧失败或用新候选覆盖旧报告。所有测试环境已关闭；新最终预算 8/8 已用满。

固定验收复现参数为 `run.mjs --mode fake|live --budget-group final-candidate-acceptance --cases fill,iframe,preference --model-calls-per-task 1`，配合已有内核、只读 Electron 依赖和显式授权凭据参数。当前计数已满，live 入口拒绝再次运行。
