# Jev 上游可复用能力验证与筛选

验证日期：2026-12-01。分支：`chore/jev-upstream-validation`。MultiZen 基线：`cfd942b9db11c8631885c1c8c9ac4941703a4aba`。

本分支包含隔离验证脚本与可审查证据，不是产品功能实现。未改动主工作区已有未提交代码，未操作用户浏览器环境。三个子代理分别验证上游项目，主验证组检查真实 MultiZen 双内核。

## 结论

**Playwright＋MultiZen 的基础路线可行；Jev 的结构化决策及子任务循环在限定合成任务上可用。三个上游完整循环都不能原样作为生产执行器。**

保留已经实测的可复用机制，生产采用宿主控制的执行层和可选决策层。没有密钥时普通操作可运行，但“每环境开关、故障自动交接、配置 UI、DSH 接管”仍属于待实现的宿主功能，不能由这些测试宣称已交付。

## 实际完成的验证

| 验证组 | 固定来源／环境 | 结果与边界 |
| --- | --- | --- |
| [jkudish](jkudish/README.md) | `cd425fac…`，原始导航循环和真实依赖，Chrome 157、Playwright 调用方 1.60／上游 1.65.1 | 13 项针对性断言完成，含 6 项不应原样采用行为的成功复现；fake 模型 transport，外部 fetch 0 |
| [Ying-Kai-Liao](ying/README.md) | `b407745…`，原始 src/test，Playwright 包映射至 1.60、Chrome 157 | 103 个上游测试通过；15 项行为探针；4 个真实 Jev 合成任务通过 |
| [jev-ultrafast](ultrafast/README.md) | `86e0096…`，原始源文件，Python 3.12.10、Chrome 157、Playwright 1.60 | 31 个上游离线契约测试通过；11 项真实页面检查，其中 8 项机制验证、3 项能力缺口；Harness 连接适配，未运行其守护进程 |
| [MultiZen 双内核](multizen/README.md) | 实际 MultiZen 驱动、Electron 33.4.11／Node 20.18.3、Playwright 1.60 | 14 项通过；CloakBrowser 146.0.7680.177、Camoufox 152.0.4-beta.30；独立测试环境和 loopback 页面 |

这些数量不能相加解释为一般成功率。负向测试“通过”表示风险被成功复现，未表示原功能可以上线。

## 保留的参考

| 能力／思路 | 实测依据 | 采用建议 |
| --- | --- | --- |
| 复用现有 Playwright Page/context | jkudish J02；MultiZen 双内核 | 保留借用接口与所有权划分；不用上游自建 context 路径 |
| 普通操作不依赖模型密钥 | jkudish J01、Ying 无 key 直接动作、双内核普通操作 | 作为独立基础层；Jev 客户端必须在策略路由之后创建 |
| 显式 transport、预算与 AbortSignal | jkudish J07/J09/J10 | 保留注入和取消传递；统一转成宿主任务状态 |
| `goal + values` 子任务及并行问题 | Ying 假 API 循环、4 个真实任务 | 由 DSH 给输入值，Jev 只选择动作和候选；不新增必需文字模型密钥 |
| 精简 DOM／无障碍快照与直接动作 | Ying 上游页面测试、双内核普通操作 | 可复用表达方式；加统一 ref、环境及文档代次 |
| 一次观察、真实节点身份 | ultrafast 真实页面测试 | 保留 WeakMap/真实节点和单次提取思路，补 frame/shadow 支持 |
| 动作与不同目标同时询问，只消费匹配目标 | ultrafast 上游契约测试、Ying 真实接口 | 保留“一次请求多问题”；复杂分组另计模型调用 |
| 模糊目标交接 | Ying 低置信度探针返回 ambiguous，0 点击 | 保留交接机制，阈值需用本项目任务校准 |
| 动作结果未知即停止且不重放 | ultrafast 真实 select 故障注入 | 作为共享执行层强制规则，不局限 Jev 模式 |

## 排除原样采用的行为

| 行为 | 已复现证据 | 处理 |
| --- | --- | --- |
| 把模型 done 当成功 | jkudish J04、Ying false-done：页面目标未实现仍返回 done | done 只触发独立验证 |
| 低置信度也执行 | jkudish J05：confidence 0.01 仍点击 | 加任务适用的准入／交接，不以类型合法代表可执行 |
| 无进展后试低概率替代动作 | jkudish J06：替代候选概率仅 0.01 仍执行 | 不采用该自动恢复规则 |
| 无关新 tab 自动抢走任务 | jkudish J11、Ying 新页探针 | 明确绑定 profile、generation、tab、popup 来源 |
| 用可复制 DOM 属性作为完整身份保证 | jkudish J12：替换节点复制 data-jev-id 后承接旧决策 | 加真实节点身份和执行前语义检查 |
| 动作结果未知后继续循环 | jkudish J13：click 已生效、响应丢失后同按钮最终点两次 | outcome_unknown 停止、记录和交回核查 |
| “传入 browser”即视为复用登录态 | Ying launch 仍新建 context，Cookie 不继承、viewport 改变 | 新增真正借用 Page/context 的入口 |
| 借用 context 仍由上游关闭 | Ying close 关闭注入 context | 宿主拥有生命周期，退出任务只释放 lease |
| 忽略取消和并发写 | Ying 已取消 signal 仍执行；同 session 出现两路请求 | 必须实现统一取消与环境写锁 |
| 进程级缓存凭据、隐式扫描 key | Ying 凭据轮换后继续旧缓存；各上游依赖全局配置 | 使用显式 credential revision 和宿主密钥存储 |
| 默认每轮静默／演示等待 | Ying 约 427–440ms 静默、960ms highlight | 用目标状态等待，默认无演示停顿 |
| 只取前 250 个候选作为完整页面 | ultrafast 实际 300 个控件只保留 250 | 加范围、分页／分组和截断状态 |
| 原快照即覆盖全部控件 | ultrafast iframe/shadow/Canvas 不进入候选 | 不用其快照替换完整普通能力；不支持时交接 |
| Python 包原样在 Windows 启动 | 默认 GBK 导入 snapshot.js 即失败，UTF-8 模式通过 | 不直接打包其原 CLI；移植时明确编码 |

## 真实 Jev 可用性

经用户提供的凭据和指定代理完成，模型为 `jev-1.14.0`。所有请求 socket peer 均记录为 `127.0.0.1:10808`，无直连回退。仅发送合成页面数据；密钥未进入证据。

- 1 次接口小校验＋4 个任务，共 **11 次真实请求**。
- 输入 token **20018**，输出 token **2795**；没有额外文字模型请求。
- API 请求中位耗时 **584ms**，范围 **479–687ms**。
- 中文填充查询、限定范围勾选、原生下拉、iframe 填写均通过真实 DOM 状态的独立检查。

[逐请求与逐任务证据](ying/evidence/live-probe-results.json)。每种任务仅一次，浏览器为普通隔离 Chrome；不是 DSH 端到端性能对照，也不是“真实 Jev＋MultiZen 完整产品集成”验收，不能外推提速倍数。

## 对原实施方案的修订

1. 保留普通 Playwright＋MultiZen 为必需基础，Jev 为按环境可选能力。
2. 从“以 jkudish 整套库包装作执行器”收敛为“复用它的借用／transport／预算机制”；其完整循环和恢复策略不直接采用。
3. 以 Ying 的子目标和值接口为参考，必须替换 context 所有权、共享 session、取消、凭据和等待机制。
4. 以 ultrafast 的身份／并行决策／未知结果保护为参考，不能把简化快照当成完整控件覆盖。
5. P0 的两个内核连接与基础操作已有证据；环境配置开关、任务服务、实际 DSH 交接、打包和匹配性能基准仍待实施／验收。
6. 没有模型 key 时上游高级入口均不会自动完成普通交接。宿主必须先路由，不能靠捕获一次异常就宣称实现自动降级。

## 复现和文件约定

各子目录 README 提供命令、固定版本、适配边界和依赖信息。原始源码／下载依赖／临时浏览器 profile／原始日志在 `.jev-validation/`，由本分支 `.gitignore` 排除。公开目录只含验证脚本与已检查的证据。

真实模型脚本必须显式给凭据文件，固定使用用户指定代理，并有调用预算。普通／故障测试不使用真实模型。不要将一轮真实接口成功替代故障注入、目标失效或结果验证测试。

本次没有改变已有用户环境，没有修改产品执行路径，没有合并或推送分支。复现时同样使用独立数据目录；不得用用户现有 profile 代替测试环境。
