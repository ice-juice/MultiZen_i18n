# KF02 继续验证

当前受测候选 `d2c7490555a1dac2edc1a35ac720f1e2b745b2f2182ce189ea14dd8f41ef023a` 已完成同源双 Mac 正常 K2a、KF01–KF04、K3 及五平台完整收据独立汇总，`fiveTargetCandidateReady=true`。本页末尾记录本轮结果；[最终审计](evidence/d2c74905-five-target-acceptance.json)与[独立五平台报告](evidence/d2c74905-five-target-independent-review.json)是当前范围依据。以下历史失败均保留原结论。文档收口提交不替代受测候选，未合 main、打 tag 或发布。

本次基线为 `fix/m6-kf02-recheck` 的 `995f7153f19834f12bc9baa06a8beed4d2da50aa00aef73681aab8e7db08dc9e`。本地工作区独立于仍有未提交修改的开发目录。

## 原件复核

[KF02 run 48680946501](https://github.com/ice-juice/MultiZen_i18n/actions/runs/48680946501) 整轮失败。6 份 ZIP 经公开下载入口取得，其 SHA-256 与 GitHub Actions 页面一致。原 ZIP、解压原件和页面快照保存在本工作区 `.cache/m6-kf02-48680946501/`；本目录 `evidence/` 保留下载清单和关键原始报告。

- ARM64：独立 metadata reducer 重新解码两个正常 K2a ZIP、配置 plist、身份过渡链、检查点、实际 SIGKILL 和恢复原件，得到 `PASS_RECOVERY_VERIFIED`。457 个源码摘要逐项匹配上述提交；独立恢复确认全部登记 actor 缺失、登记进程组为空、钥匙串恢复与删除完成。仅限这一次原候选的 KF02，不授予业务或发行资格。
- Intel：实际 D 包源码准备在 `git checkout --detach <基线SHA>` 失败，尚未执行本 job 正常 K2a 或 KF02。原始 preparation 报告、CI 日志均未保存 Git 的退出码、信号或 stderr，因此不能认定具体原因是超时、磁盘或文件系统问题。原轮失败保持不变。

## 修复

- 删除把 `proc_pidinfo=ESRCH`、但 `kill(pid, 0)=0` 的失败诊断当作“已退出”的清理分支。身份未知继续失败，不发送信号，不允许把清理记为完成。
- 登记后代和父进程仅在精确临时失败模式下做有限只读重查。三个阶段各最多 5 次，共用原期限和额外最多 1 秒；每次重新核对配置、helper 和登记身份。只有原生成功返回且 `kill(0)=-1/ESRCH` 才证明缺失。最终父快照仍列出目标 PID 时拒绝，不假定 PID 复用。无关 helper 增减可以接受。
- 保存全部有限重查观测及清理诊断中的副本，保留最初失败。未知结果、额外输出、非预期退出码和缺少原生缺失证明都不能变为通过。
- Mac 完整源码 checkout 使用独立 300 秒预算；其他 Git 操作默认仍为 60 秒。失败报告新增 Git 退出码、信号、是否终止、输出长度/摘要及有限 stderr。完整 B/D 源码比较、原 B 不变和独立对象库检查继续执行。预算调整不是对历史根因的确认。

## 本地检查

固定 Node `22.23.5`：Keychain、Mac D 和共享 Git 来源检查共 142 项通过。Python POSIX 目录共 124 项：123 通过、1 项 POSIX 专用检查在 Windows 跳过。日志位于 `.cache/m6-node-local.log`、`.cache/m6-python-local.log`。这些检查不替代 Mac 原生验收。

## 后续门禁

冻结同一新提交，依次完成双架构 SDK/真实进程探针、正常 K2a 与独立恢复、KF01–KF04 首次故障运行及原件复核，最后进入 K3。正常产品路径可以并行验证 Windows/Linux，但旧提交的通过不能授予新提交资格。macOS 13、正式签名/公证和最终发行资格继续分别保留。

## 7493b9a 原生复测与新增修复

[产品 run 49001579759](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49001579759) 的两个 Mac SDK/真实进程探针原件均已下载、核对 Actions ZIP 摘要并独立复算，7 个源码路径均绑定 `7493b9a2753b1f009dc3372e55cee938973ad4aa224040140906f85be4943674`。此结果只授予该候选的探针范围；正常 K2a 尚未完成复核。

该轮 Windows 完整 M4 与 A→B→A 已通过，但归档测试把 `windows-archive-node22.json` 和 `windows-system-tar.json` 写回已提交的历史证据目录，使 D 来源检查拒绝脏工作树。归档测试现将 CI 报告放入已由工作流收集的 `evidence/m4/product-ci/win32-x64/`，本地报告放入忽略的 `.runtime/`。18 项真实归档检查通过，历史报告摘要不变；不通过放宽源码干净检查解决。

[Linux run 49001750970](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49001750970) 两架构均完成 D 准备，但 collector 拒绝 `Only bounded original evidence files`，后续桌面会话尚未执行。生产者按紧凑 JSON 预检 8 MiB，实际 receipt 写入缩进 JSON，存在确定的大小判定差异；历史错误未保留具体违规文件，不能将重现场景当作历史文件的实际测量。

修复统一为紧凑 JSON 写入并在实际序列化后检查字节数，保留全部原始字段和 8 MiB 上限；其他 receipt 调用默认格式不变。新增 23,000 条完整清单端到端测试：缩进格式超过上限、紧凑格式通过，超限重写保留旧原件，collector 逐字节保留清单，短报告重写正确截断。collector 新错误包含具体文件名、字节数和链接数，避免再次丢失定位信息。

追加本地回归：Linux D 17 项、原生模块隔离 5 项、打包契约 11 项、Windows 归档 18 项通过。隔离测试首次因新工作区缺少输出父目录失败，创建其规定的 `apps/desktop/release/` 后 5 项重跑通过；原失败日志保留。上述修复改变候选，最终资格必须重新取得同源原生收据。

## 70ebd732 原件复核与完整清单边界

[Linux run 49003369370](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49003369370) 两架构 D 准备与收集均通过；整轮仍失败。x64 的完整原件显示 B→D→B 在 `B-create` 断言 `1 !== 2`：当前公开 `create(name,nodeId)` 会复用同一节点已有实例，而该场景需要分别保存开启、关闭意图。共用测试入口改用公开 `createConfigured(input,true)`，断言两实例不同且仍引用原节点，只开启第一个。旧 A 的兼容入口保持原合同。

x64 D 准备 ZIP `16629462200` 的 SHA-256 为 `8e678fa13e7a7b62ccd8e64309b2ae2f772f13f92d76c34bfe768e1a1f9ca6fe`；19 个原文件摘要全部匹配。`preparation.json` 为 7,298,048 字节，`original-b-source.json` 为 7,210,982 字节，两者均保留 23,316 个源文件。产品 ZIP `16629178432` 的 SHA-256 为 `1d856e2b53a3e54b282b45ceda3f7917de57cbac72f2e1b3f072ba2fc999430d`；首次失败和回收结果分别保留在 `.cache/m6-native-70ebd732/`，回收完成不能改写失败结果。

[产品 run 49003525430](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49003525430) 两个 SDK 原生探针已独立核验，7 个来源路径分别绑定该提交。Windows 的 M4、A→B→A 通过后，D 准备在写完整源码清单时报告 `JSON evidence exceeds its limit`，B→D→B 尚未执行。Windows 的 `preparation.json`、`original-b.json` 现使用具名 8 MiB 紧凑 JSON 合同；其他 JSON 仍为 2 MiB，总收集仍为 16 MiB，来源、摘要和无链接检查继续执行。

完整 Git 树实测为 23,316 个文件、648,707,878 字节，树列表 4,716,908 字节。canonical 原实现的 20,000 文件、512 MiB 总量、4 MiB 树列表无法容纳当前真实仓库；现分别设置 32,768 文件、1 GiB、8 MiB 有界上限，单 blob 仍为 32 MiB，未排除任何源路径。生成的原候选 canonical JSON 为 14,458,782 字节，SHA-256 `ec71dc805982c02234c5bdb6d0c431c6edcf6723b0bc9059c7fc0c0f7d900beb`。仅此 manifest 的读写上限为 32 MiB，仅 D 准备原件为 8 MiB，普通发行报告保持 2 MiB，保留原字节与摘要。

本地新增复核：共享实例/Keychain 129 项、Windows D 26 项通过；发行 Python 套件 121 项中 120 通过、1 项需外部原件的检查跳过。完整 Git manifest 生成成功，全部 23,316 路径保留。日志位于 `.cache/m6-independent-fixture-local.log`、`.cache/m6-windows-disabled-local.log`、`.cache/m6-release-local.log`。这些修改须使用新冻结提交重新运行原生验证。

## c1f69fb3 兼容性原件与收据消费端

前两候选 `7493b9a2` / `70ebd732` 的两个 Mac 正常 K2a ZIP 均已独立解码、验证创建链和恢复原件，各自 457 个来源摘要绑定各自 Git 提交。前两整轮失败记录不变，不将其正常 K2a 用作更新候选的准入。

[Linux run 49006617485](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49006617485) 的 x64/ARM64 产品、AppImage 双浏览器、A→B→A→B、B→D→B 均完成。下载产品 ZIP 后独立重算两套运行合同：每架构 B→D→B 为 3 阶段、9 次真实认证成功、3 次明确策略拒绝；A→B→A→B 为 4 阶段、10 次认证请求和 3 次旧平台拒绝。原 runtime/controller/admission 摘要、来源和同一私有会话清理均匹配。每架构核对 1,146 条场景来源绑定。

从 `c1f69fb32d3d4364ec918466ba2360fe1d40efbc7f44105f41edd306e9d767c6` 全部 Git 对象独立生成的 canonical manifest 与 Linux x64/ARM64、Mac ARM64 三份原件逐字节一致：23,318 路径、14,459,823 字节，SHA-256 `6b1dcf51c46cce0c2d70cf33320afdd38a35b6487d115b76d6d465cdae9bd64c`。这三份收据仍为 `INCOMPLETE_NATIVE_RELEASE_RECEIPT`，阻断是更新器来源绑定仍用默认 2 MiB 读取该 manifest。补齐 `updater.bind_source` 与发布预检的具名清单上限；普通 runtime JSON 仍限制为 2 MiB，摘要、原始来源和发布授权检查均保留。

新增完整收据回归以真实 Git blob/tree 构造额外 23,318 路径，经过 canonical 生成、更新器校验、Windows 手动安装器原件校验和收据保留全链路，实际 manifest 超过 2 MiB，仍要求真实合同全部通过。边界测试同时拒绝普通报告超限、清单改字节及超过 32 MiB。发行套件 122 项中 121 通过、1 跳过；发布预检套件 33 项中 31 通过、2 跳过；大型清单完整 producer 定向测试通过。首次定向命令使用了不存在的测试类名而未执行，修正为 `CollectionBoundaries` 后运行通过，两次日志分别保留。

[产品 run 49006706559](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49006706559) Windows M4 原安装器在约 2 秒后以 `3221225477 / 0xC0000005` 退出，非超时，受控进程回收确认。原安装器 SHA-256 `d4aebf5ce36388fe70c0071bf8f5dbcc84e3927a596adc42799d26bf27046f51`。只读 WER 查询超时，无故障模块证据；原因仍未知，不将源码清单修复描述为 NSIS 修复。该轮 Windows M6 依赖前置未执行。Mac 两架构 SDK 已独立核验，ARM64 正常 K2a 已导出，Intel 尚在完成 D 构建。本节新增修复仍需新候选原生验收。

本轮完整原件、ZIP 下载清单与独立复算结果位于 `.cache/m6-native-c1f69fb3/`。上述运行未创建发行版、标签或合并主分支。

## 9a227a98 原生结果与 KF02 清理观测修复

候选 `9a227a98193702ac11be393e1897cce2de8a164fd5f1e751453d0cac2eb40b4a` 的[正常产品 run 49009064189](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49009064189) 与 [Linux run 49008988438](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49008988438) 均成功。双 Mac SDK 各 7 个源码绑定、正常 K2a 各 19 份原件与 457 个源码绑定均已独立复核。Linux x64/ARM64 与 Windows 的完整原生收据独立复算通过；Windows 包含 4 次真实 NSIS 安装器切换、16 次认证请求和原 B 恢复。完整 canonical 清单从 Git 独立重建并与原件匹配，保留 23,318 个文件。通过范围仅属于此候选，Mac K3 尚未执行。

同源四故障轮绑定正常 run `49009064189`。KF02 run `49013956514` 的 ARM 首次运行真实终止 worker 后，在 `pre-signal-SIGKILL` 查询已登记 helper 时出现 BSD ESRCH 但 `kill(0)=0`，原生身份未知；清理正确拒绝通过，后续独立恢复也保持 `FAIL_CLEANUP_UNKNOWN / RECOVERY_PREVIOUS_CLEANUP_FAILED`。其原始 ZIP `16635060027` 的 SHA-256 为 `bb943cd276436bd596dcb3ec21e9b70fe6fe53e4a4d3997fa9ef3aebdf5275b3`；90 份已有原件摘要及 457 个源码绑定已核对，缺失原件仍列明。[失败复核摘要](evidence/kf02-9a227a98-cleanup-failure.json) 保留最初观测、信号和执行标识，未授予故障资格。

定位到有限后代重查仅覆盖 `observe-tree`，没有覆盖清理中的 `same-actor`。修复将同一有界只读算法用于明确的清理阶段：要求完整登记子身份、唯一登记父身份、原父子边、已拥有的进程组、无未完成变更意图及未变更的配置/helper。三个阶段各最多 5 次读，共用原期限且额外不超过 1 秒；只有新的原生成功结果及 `kill(0)=-1/ESRCH` 可以证明缺失。清理期间允许父进程或目标保留其他全部身份字段而被 reparent 到 PID 1；活目标的这种变化另须原父进程前后两次原生缺失证明。身份复用、错误输出、未知状态、父快照矛盾或未证明 reparent 都返回最初失败，重查本身不发送信号。

SDK 增加独立 `registeredCleanupDescendant` 真实进程探针，使用单独父子进程、真实 kqueue 退出和原生 helper 读回，验证 `same-actor` 清理重查确实发生，不接触 Keychain。新探针仍待双 Mac 原生运行。最终本地 Python POSIX 套件 128 项中 127 通过、1 跳过；Node Keychain 套件 115 项通过，`git diff --check` 通过。日志为 `.cache/m6-cleanup-recheck-python-full-recheck.log` 与 `.cache/m6-cleanup-recheck-node-full.log`；此前本地命令/环境失败日志均保留。

KF04 run `49013956947` 的 ARM 在 M4 共享产品步骤发生独立的 `PRODUCT_DOM_READY_TIMEOUT`，未执行故障；强制回收后来确认完成，但最初 M4 失败不变，根因尚未确定。KF03 ARM 上传成功原件，但不能替代双架构整轮资格。四个旧候选 run `49013957390` / `49013956514` / `49013956780` / `49013956947` 已在核实活动 job 尚未进入 Keychain 阶段后请求取消，并已读回全部 `Cancelled`；已有 ARM 失败原件保持失败。

上述修复改变候选，必须重新冻结源码并取得双 SDK、正常 K2a、Windows/Linux 收据、双 Mac 四故障原件，之后才可进入 K3。全部原始下载、独立复算和 CI 日志保留在 `.cache/m6-native-9a227a98/`。未启动 K3，未合并主分支、打标签或发布。

## a509b981 原件复核、清理升级顺序与期限中止

候选 `a509b98126c5e1031a368a28241b8f14fd44c13b1ead864443196c2678b82542` 的[正常产品 run 49018326459](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49018326459) 成功，用时 42 分 2 秒；[Linux run 49018227595](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49018227595) 成功，用时 13 分 27 秒。双 Mac SDK 的清理重查均真实触发并取得原生缺失证明；正常 K2a 各 19 份原件与 457 个源码绑定独立复核通过。Windows 与双 Linux 的完整原生收据独立复算通过，包括真实安装包、兼容性及 Windows NSIS 版本往返。完整 Git 清单保留 23,319 个文件，14,460,366 字节，SHA-256 `7a598cc7dbbd0d30e62cd0f10807465c6e2607a4749353592ec3c5f7409d3b33`。这些通过仅属于该候选。

同源故障 run：KF01 `49022686931`、KF02 `49022687333`、KF03 `49022687091`、KF04 `49022687341`。KF01/KF03/KF04 的 ARM 首次故障原件均已独立解码，457 个源码绑定与原正常双 K2a ZIP 均一致，得到 `PASS_RECOVERY_VERIFIED`。这三个 ARM 结果不能代替双架构故障资格。

KF02 ARM 再次在 `pre-signal-SIGKILL` 失败。这次清理重查已真实执行：父应用仍以原 start/uid/pgid/executable 存活，PPID 已变为 1；后代五次读回仍为 BSD ESRCH、`kill(0)=0`，没有原生缺失证明。清理拒绝通过，随后独立恢复保持 `FAIL_CLEANUP_UNKNOWN / RECOVERY_PREVIOUS_CLEANUP_FAILED`。90 份已有原件摘要与 457 个源码绑定均核对；[失败摘要](evidence/kf02-a509b981-escalation-failure.json) 保留观测、信号及缺失原件。原件证明旧算法在后代身份未知处中止，未向仍存活父应用升级 SIGKILL；它本身不证明该未知 PID 的全部内核状态。

清理现根据已登记的 PPID 关系排序，不依赖 JSON 键序或 PID 数值。SIGTERM 仍先处理后代，SIGKILL 升级先处理父进程；每次发送信号前仍重新核对身份，不向身份未知的进程发送信号。登记图有环则在信号前失败。最终仍逐个要求原生缺失证明，保留未知状态和原期限。SDK 的受控父进程在启动子进程后忽略 SIGTERM，持有已退出子进程不回收；真实 kqueue 与 helper 必须观察到退出事件和矛盾 ESRCH，随后独立证明父进程仍存活，再验证实际 SIGKILL、全部进程缺失和进程组为空。探针调用账本从 64 条调整为有界 128 条，以容纳完整 3 秒等待观测；总体期限未改变。独立 EOF 回收不能改写生产清理失败。

KF03 Intel 在实际 Keychain/故障前的合同测试失败：[期限失败摘要](evidence/kf03-a509b981-deadline-failure.json)。测试断言超时后 `signal.aborted` 为 true，原实现若在定时器回调前由 `remaining()` 发现超时，仅抛错而未中止共享信号。本地用可控时钟稳定复现“调用前已超时”和“微任务执行前超时”。修复使每个过期检查同步中止信号；定时器、三个执行前检查点、已运行的 signal-aware 工作及后续命令拒绝均有确定性回归。

KF03 整轮保留 `Failure`；其余三轮在 ARM 恢复/收集结束、原件保留且活动 Intel job 尚处于产品或 D 构建时取消，均已读回 `Cancelled`。未中断活动 Keychain 恢复。最终本地 Node Keychain 117 项通过；Python POSIX 131 项中 130 通过、1 跳过，日志保留在 `.cache/m6-escalation-node-full.log` 与 `.cache/m6-escalation-python-full.log`。新原生探针及变更后的完整候选仍需重新验收；K3 未执行。所有本轮 ZIP、原件、失败日志和独立复核均位于 `.cache/m6-native-a509b981/`。

## 10e554e2 原生升级探针与 Mac 完整源码清单

候选 `10e554e284e7859b67389c477c631f881ee0242839c2f8004b7be9c785fe7adc` 的[产品 run 49028260877](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49028260877) 已提供双 Mac SDK 原件，ZIP 摘要和 7 个源码绑定均已独立核对。两个架构均通过真实 kqueue 与 helper 观察到未回收子进程的矛盾 ESRCH，证明父进程在 SIGTERM 后仍存活，实际信号顺序均为子进程 SIGTERM、父进程 SIGTERM、父进程 SIGKILL。随后三个登记进程原生缺失、全部登记组为空。ARM/Intel 原生调用账本分别为 73/71 条，全部在 128 条上限内。此结果只授予受控进程探针范围。

ARM 的 D 源码派生完成且原 B 保持不变，但写入完整 `original-b.json` 的缩进 JSON 超过 8 MiB，D 包构建与 Keychain 尚未执行。[失败摘要](evidence/mac-source-10e554e2-size-failure.json) 绑定原 ZIP `16640167637`、SHA-256 `c82852f39a52057d5f7884b887181902fc02dded81c83427d136a91b2b53ffb4`，已有索引文件摘要及源码绑定均核对。超限正文未落盘，不能声称测得原完整文件大小；从 Git 独立重建的 23,321 项文件部分为 8,377,284 字节（缩进）或 7,211,206 字节（紧凑），尚未包含 native 文件及 refs。这是复现场景，不替代丢失的原正文。

Mac 原 B 清单现使用紧凑序列化，保留完整字段、全部路径、原 SHA 与 8 MiB 上限；其他 JSON 默认格式与上限不变。新回归覆盖 23,321 项清单的真实写入、读取和 collector 原字节复制，并拒绝超限重写和重复独占写入；拒绝后旧原件不变，普通 runtime JSON 仍按原上限读取。Mac D 专项 16 项通过，日志为 `.cache/m6-mac-source-compact-full.log`。

[Linux run 49028568373](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49028568373) 两架构 CI 成功，尚未作为本候选完整收据独立归约。上述序列化修复再次改变候选，双正常 K2a、四故障、K3 与五目标收据仍须绑定新冻结提交。原始 SDK、失败 ZIP、完整日志和 Git 清单重建结果位于 `.cache/m6-native-10e554e2/`。

## 944b357b 原生清单通过与受控子进程退出观察

候选 `944b357b159e142ab055c5386aa236d4800df3e95cd6c8319dc75f713c4b116b` 的[产品 run 49031092039](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49031092039) 双 SDK 原件已独立复核通过，7 个源码绑定一致，父进程升级的受控原生场景仍通过。[Linux run 49031208573](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49031208573) 两架构的完整原生收据均独立通过，23,322 个源码文件完整匹配。ARM Mac 完成 D 包准备，确认完整清单的紧凑写入已通过真实流程。

ARM 正常 Keychain 首次执行仍失败：[观察失败摘要](evidence/owned-exit-944b357b-observation-failure.json)。原 ZIP `16642135389` 的 SHA-256 为 `c432fd18cd118ced49f70dd24f17e816c605f7ecb75fd2876d85544174b015e1`，保留 environment/fixture/recovery 三份报告，457 个源码绑定核对一致。已持有的 worker `Popen` 在原生查询前后两次即时 poll 都返回 None；helper 对该 PID 返回 BSD ESRCH、`kill(0)=0`，原实现没有重查。最初原件没有证明查询时进程已退出。之后独立恢复报告通过，原 fixture 继续为 FAIL，未导出完整正常 K2a 原件图。

对这个精确原生错误模式，新增同一持有句柄的有界退出轮询：最多五次，轮询与随后唯一一次原生重查共用原期限和额外不超过 1 秒的期限。每次校验句柄对象/PID、helper、配置与未完成启动标记；只有真实取得该句柄的退出码后才允许原生重查，最终缺失仍要求新的 `kill(0)=-1/ESRCH` 证明。一直未退出、权限或其他错误、额外输出、句柄替换、配置变更均保留最初失败，不发送信号或通过 PID 搜索回收。原即时退出路径和 PID 复用/身份变化拒绝保持原合同。

首次观测保留各次 poll、退出观察与共享期限；SDK 校验器验证有界轮询元数据及后续原生结果。直接子进程探针增加独立的受保护配置，供实际进入该路径时校验；没有伪造原生结果来要求迟到 poll 分支必定发生。本地覆盖迟到退出、一直存活、共享期限、句柄/配置变化、启动未完成、轮询错误及非法原始错误包。Node Keychain 118 项通过；Python POSIX 136 项中 135 通过、1 跳过，日志为 `.cache/m6-owned-exit-node-full.log` 和 `.cache/m6-owned-exit-python-full.log`。首次本地探针模拟暴露 Windows 不支持 O_NOFOLLOW 的初始化顺序，配置创建移入受控子进程的 try/finally 后重跑通过，初始日志仍保留。新候选的完整原生门禁仍待重新取得；K3 未执行。

## c01214c6 原生结果与首次发现子进程的缺失复核

候选 `c01214c6a22d3253eda6006df23585c6ce3b5fb5c29a9deade8d4e6593172bab` 的[正常产品 run 49035230613](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49035230613) 用时 40 分 5 秒，整轮失败。双 Mac SDK 原件均独立通过；ARM 正常 K2a 的 19 份原件与 457 个源码绑定独立通过。SDK 和 ARM 正常 K2a 没有记录 `ownedExitWait`，不能声称迟到退出分支已经在这些原件中触发。[Linux run 49035360830](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49035360830) 两架构完整原生收据均独立通过，23,323 个源码文件全部匹配；Windows CI 完成且无失败步骤，完整收据的独立复核另存本轮证据目录。

Intel 在第四次 A 探针中观测父进程刚列出的 PID `87996` 时失败：[首次发现子进程失败摘要](evidence/listed-child-c01214c6-observation-failure.json)。前三次 A/B/D safeStorage 探针已成功，但完整正常门禁未通过。原 ZIP `16644471217` 的 SHA-256 为 `a68a100af50c93585832bf3e49ef73b8679676122a2f7868c39027f8bce3f11c`；environment/fixture/recovery 三份报告的 457 个源码绑定均核对一致。原 helper 返回精确 BSD ESRCH、`kill(0)=0`；目标尚无已登记身份，也不是持有的 Popen 子进程，原逻辑未执行重查。原件不证明该时刻目标已退出。之后独立恢复通过，原 fixture 保持 FAIL，未形成双正常 K2a 准入。

首次发现子 PID 现携带实际父链进入只读复核。仅精确的矛盾 ESRCH 错误包可触发；父链的每个身份必须已持久登记、边必须匹配本次快照，目标 PID 在持久与当前跟踪记录中均不得已有身份。沿用三个阶段各最多五次读取、总额外不超过一秒且不超过原期限的合同。只接受新的原生 `kill(0)=-1/ESRCH` 缺失证明，并要求最终父快照不再列出该 PID；目标仍存活、父身份变化、父快照矛盾、配置/helper 变更或未完成启动标记均保留首次失败。不向未登记 PID 发信号，不登记重查读到的活身份。

SDK 新增 `listedChildAbsence`：真实父进程持有子进程，生产登记簿仅含父身份；kqueue 确认子进程退出后由原 helper 首次读出矛盾 ESRCH，再由真实父进程回收。生产代码必须完成有界重查，取得原生缺失证明，父进程仍存活，前后登记簿均不得加入该子 PID。独立校验器强制核对此探针及原始首次失败、父身份、期限和原生缺失字段。探针不访问 Keychain，仍需双 Mac 原生执行。

本地 Node Keychain 119 项通过，Python POSIX 144 项中 143 通过、1 跳过；新增绑定变更定向 8 项通过。日志为 `.cache/m6-listed-child-node-full.log`、`.cache/m6-listed-child-python-full.log` 与 `.cache/m6-listed-child-binding.log`。首次 Python 运行保留于 `.cache/m6-listed-child-python-initial.log`：旧测试断言首次发现子进程不得重查，现改为验证其不能被认领为活身份，首次失败仍保留。上一候选 `944b357b` 最终用时 53 分 52 秒并失败；其 Intel 正常 K2a 的 19 份原件及 457 个来源已独立通过，ARM 首次失败不变。新候选仍须完成同源正常门禁、KF01–KF04、K3 与五目标汇总。

## 313410f8 双正常门禁、ARM 四故障与 SDK 总期限

候选 `313410f8ad3cf0e7b392042fb02eaf12f8b73fa558cecedf3762379efd28b194` 的[正常 run 49039773671](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49039773671) 成功，用时 40 分 53 秒；[Linux run 49039848124](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49039848124) 成功，用时 13 分 57 秒。两个 Mac SDK 的 `listedChildAbsence` 真实触发并经独立核验：首次为矛盾 ESRCH，之后新原生缺失证明成立，前后生产登记簿均只有父身份。双正常 K2a 各 19 份原件与 457 个源码绑定独立通过；Windows 和双 Linux 完整原生收据独立通过，canonical 清单保留 23,324 文件。上一候选 c01214c6 的 Windows 收据也完成独立 PASS，首次下载超时后重新下载原 ZIP，未重跑产品或改写原件。

同源故障轮为 KF01 `49043840677`、KF02 `49043667664`、KF03 `49043840744`、KF04 `49043840855`，均绑定正常 run `49039773671`。四个 ARM 首次故障原件均已独立得到 `PASS_RECOVERY_VERIFIED`，每份 457 个来源绑定与双正常原 ZIP 均匹配。原件及独立审查保留于 `.cache/m6-native-313410f8/fault-originals/`；这些单架构结果不能替代双架构准入。

KF02 Intel 的[早期 SDK 失败摘要](evidence/sdk-313410f8-suite-deadline-failure.json) 绑定 ZIP `16646297477`、SHA-256 `ea9836eb7459eba093eafbd612df31f388e6a7a8daf3a5c0b4679e9f82554f0a`，7 个源码摘要匹配。三个后代重查探针均通过；树清理实际按子 TERM、父 TERM、父 KILL 执行，生产清理返回成功，三个最终 actor 均有原生缺失证明。然而 SDK 最后的独立进程组查询仅剩 `0.026028208000070663` 秒，`ps` 超时，没有完整最终组快照，SDK 仍正确为 FAIL。60 条已返回原生调用保留；EOF 后备清理不改写原失败。工作流 SDK 设置 `continue-on-error`，步骤 conclusion 显示 success，但真实 outcome 仍为 failure，因此该 job 的正常 Keychain、恢复与故障注入均跳过，最终门禁拒绝；不能把表面绿色步骤当 SDK 通过。

增加探针后仍共用原 12 秒总期限，导致最后检查预算不足。五个顺序真实进程场景现共用固定 30 秒总期限，编译入口的外层进程限时为 40 秒，留出有界 EOF 清理和 JSON 输出时间。报告保留 `timing` 的开始、固定期限和完成时间，独立校验器拒绝缺失、延期、倒序或超过期限。生产重查额外最多一秒、每阶段最多五读、实际 TERM 等待、身份校验和最终组为空要求均不变；没有延长或重置生产观测期限。可控时钟测试覆盖前序消耗、最后 26 毫秒、恰好过期和逾期拒绝。

本地 Node Keychain 119 项通过，Python POSIX 145 项中 144 通过、1 跳过，日志为 `.cache/m6-probe-budget-node-full.log` 与 `.cache/m6-probe-budget-python-full.log`。KF02 整轮保持 failure；另三轮在 ARM 恢复收集结束、原件独立保留且活动 Intel 仍未进入 Keychain 时请求取消。新候选须重新完成同源门禁；K3、macOS 13、正式签名公证与公开发行资格仍未取得。

## a1e1516f 三个双架构故障通过与嵌套父进程轮询

候选 `a1e1516ffcd5fe324c8d4a9fb741627ebb3bcfd0d881d4cf592cc1c491a045d0` 的[正常产品 run 49047202252](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49047202252) 成功，用时 45 分 50 秒；[Linux run 49047266300](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49047266300) 成功，用时 14 分 4 秒。双 SDK、双正常 K2a、Windows 与双 Linux 完整收据均独立通过，全部 23,325 个 canonical 源文件匹配。正常 SDK 探针 Intel/ARM 实际用时约 6.68/4.68 秒，包含完整最终进程组检查。

同源故障 KF01 `49051560143`、KF02 `49051459715`、KF04 `49051560688` 均整轮 Success，其双架构首次故障原件均独立配对 PASS，每架构 457 个源码绑定。KF03 `49051560262` 的 ARM 原件通过，Intel 在共享六浏览器矩阵中第五个 Chromium CDP 端点就绪超时，Keychain/故障未执行；原记录保持 Failure。已登记四个浏览器和产品主进程后来回收完成，不能改写最初失败，底层启动超时原因未确认。[产品失败摘要](evidence/kf03-a1e1516f-product-readiness-failure.json) 保留原 ZIP 摘要、14 个验证器源码绑定、实际已完成条目和回收范围。

为检查该前置产品失败是否复现，用同一 SHA、同一正常 run 创建独立完整 KF03 dispatch `49054820224`，未重跑或覆盖旧 run。该轮 Intel 产品阶段通过，原 CDP 失败未复现；ARM 新故障原件独立通过。Intel 随后的正常 Keychain 前置出现另一失败，整轮用时 55 分 51 秒并 Failure，实际 Intel KF03 仍未执行。[嵌套父观测失败摘要](evidence/parent-poll-a1e1516f-observation-failure.json) 绑定 ZIP `16652533537`、SHA-256 `c297462bab2df77734722811e491f12650f82dcb25e24592c0d1aedbd76356c2`，457 个源码绑定核对一致。

原件显示已登记应用子进程 `24450` 的重查成功取得 `kill(0)=-1/ESRCH`。父 Node `24318` 的前快照为原身份存活，后快照连续五次返回矛盾 ESRCH、`kill(0)=0`；记录中的持有 Popen poll 一直停留在进入重查前的 None。嵌套 query 直接调用原 helper，没有重新轮询已经持有的句柄，因此父进程在此期间退出时不能被本进程回收。原件本身不证明五次读回时所有内核状态，首次 FAIL 与后续独立恢复 PASS 分别保留。

每次嵌套原生读前现调用同一 `poll_owned_children()`，先后校验所有已有句柄对象及 PID 未变化，并重新验证配置/helper/登记父链和原期限。只轮询本 lease 原持有 Popen，不搜索 PID，不发信号；退出码仍不能替代原 helper 的新原生缺失证明。父子各阶段五读、额外最多一秒和原总期限保持不变。新增 `exitingOwnedParent` 原生探针通过真实管道与 kqueue 让父进程在子缺失之后、第一次 parentAfter 原生读之前退出；第一次父未知、下一次持有句柄 poll 取得退出码、后续父原生缺失以及最终缺失必须全部进入原件并由独立校验器验证。

本地 Node Keychain 120 项通过；Python POSIX 148 项中 147 通过、1 跳过，日志为 `.cache/m6-nested-poll-node-full.log` 与 `.cache/m6-nested-poll-python-full.log`。初始 Python 测试追加位置错误导致旧断言落入新方法，修正后全量通过，原失败日志 `.cache/m6-nested-poll-python-initial.log` 保留。新探针仍需双 Mac 实测，变更后的源码须重新完成正常门禁、四故障和 K3；此前候选的通过不转移到新提交。

## 97812adf 嵌套父退出探针与 Mac Chromium 冷启动

候选 `97812adf8ef4dd88a0a95486b2f41f72f4bc42d474265625bca0f2605de637f6` 的[产品 run 49060188697](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49060188697) 双 SDK 原件独立通过，`exitingOwnedParent` 两架构均真实触发：第一次 parentAfter 原生未知，下一次原持有 Popen poll 返回 0，第二次 parentAfter 与最终父快照均取得新原生 `kill(0)=-1/ESRCH`。Intel/ARM 全套探针实际用时约 18.44/4.19 秒，仍在固定 30 秒总期限内。ARM 正常 K2a 的 19 份原件、457 个源码绑定独立通过。[Linux run 49060269714](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49060269714) 两套完整原生收据独立通过，23,327 个 canonical 文件完整匹配。

Intel M4 普通产品矩阵在首个 Chromium 启动时失败：[Mac CDP 失败摘要](evidence/mac-cdp-97812adf-readiness-failure.json)，原 ZIP `16653604160`、SHA-256 `b15d105cca71929cc1285caeb65170162c87e8ea9a5c6d8744589eb2fd1783db`。日志已有 DevTools WebSocket 地址，失败分类为 page，即端点已就绪但页面目标未在现有 15 秒共同启动窗口内出现。普通矩阵保持 FAIL，同一 job 后续共享六浏览器矩阵全部 PASS，两份矩阵各 14 个验证器源码绑定核对一致。底层启动延迟原因未证明，不能据此声称是系统扫描、CPU 或 GPU 故障；正常 Keychain 尚未执行。

macOS Chromium 冷启动现采用与 Windows 相同的 60 秒窗口；Linux 仍为 15 秒。端点、页面和连接继续共用一个绝对期限，未增加启动重试；sandbox 崩溃快速中止、失败浏览器回收、代理测试预算及产品矩阵验收要求保持原合同。该调整允许正常但较慢的 Mac 启动，不能把旧失败改为通过，也不能宣称已证明 60 秒足以覆盖原场景。

本地可控时钟测试 5 项通过，覆盖端点 18 秒、页面 42 秒的冷启动、Linux 原预算、阶段切换不延长期限和连接失败期限。真实 Chromium 驱动生命周期模拟 4 项通过，桌面 TypeScript 检查通过，日志为 `.cache/m6-mac-cdp-readiness-recheck.log`、`.cache/m6-mac-cdp-lifecycle.log` 与 `.cache/m6-mac-cdp-typecheck.log`。首次命令误用根 node_modules 的 Vitest 路径，未运行测试；按仓库工作区依赖路径修正后通过，初始日志 `.cache/m6-mac-cdp-readiness.log` 保留。新候选需要完整原生复测。

## 966abae2 四故障通过与 K3 CLI 模块加载修复

候选 `966abae2ba8f553ac9ec2d7c132ec6ebfbccf7a0166d9ca5fe36e74dd7625e39` 的[正常产品 run 49063016352](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49063016352) 成功，用时 41 分 38 秒；[Linux run 49063092561](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49063092561) 成功，用时 12 分 26 秒。双 SDK、正常 K2a 各 19 份原件与 457 个源码绑定均独立通过；Windows 与双 Linux 完整原生收据独立复算通过，canonical 全部 23,329 个文件匹配。Mac 本轮产品矩阵通过不改写历史 CDP 失败，也不证明所有冷启动都在 60 秒内。上一候选 `97812adf` 的 Windows 完整收据已补充独立通过，整轮 Intel 失败不变。

同源四故障均保留第一次 attempt，全部双 SDK 与双架构首次故障原件独立通过，恢复状态为 `PASS_RECOVERY_VERIFIED`。每架构 457 个来源摘要与该提交、原正常双 K2a ZIP 一致：

| 场景 | run | 整轮结果 | 用时 |
| --- | --- | --- | --- |
| KF01 | [49066718872](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49066718872) | Success | 55 分 45 秒 |
| KF02 | [49066612241](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49066612241) | Success | 1 小时 7 分 49 秒 |
| KF03 | [49066718837](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49066718837) | Success | 42 分 51 秒 |
| KF04 | [49066718971](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49066718971) | Success | 29 分 19 秒 |

[K3 run 49072394716](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49072394716) 的双 SDK 与认证前置准入通过。ARM 在直接执行 `keychain-fixture-ci.mjs business` 时立即以 13 退出，原日志为 `Detected unsettled top-level await`，尚未创建 fixture/environment。独立恢复原件为 `NOT_REQUIRED / ENVIRONMENT_NOT_FOUND_BEFORE_LEASE_PREPARATION`，`leasePreparationEntered=false`。业务 proof 和 closure 没有形成，不能授予业务或五目标资格。[首次失败复核](evidence/k3-966abae2-entry-failure.json) 保留 ZIP 摘要、正常/四故障配对结果、完整收据绑定与原日志摘要。ARM 留存 admission 的十份原始 ZIP 另经离线重新验证，54 个准入源码摘要匹配受测提交；只证明前置，不证明业务执行。

直接 CLI 在模块顶层 await `main()`，business 又动态加载 admission；admission 的恢复依赖静态导入同一个尚未结束求值的 fixture 模块，形成等待循环。回归在固定 Node 22.23.5 的新子进程执行真实 CLI 和完整导入图，只替换测试的宿主 context，使用非法前置选择保证进入原生工作前拒绝。旧实现稳定重现退出码 13；修复让 CLI 模块先完成求值，并在原 `main()` Promise 上保留失败处理和退出码 1，动态加载及前置校验保持不变。

定向 31 项、全部 Keychain Node 121 项通过，日志为 `.cache/m6-k3-entry-targeted-recheck.log`、`.cache/m6-k3-entry-node-full.log`；首次复现和修复过程中的失败日志均保留。本地检查不证明原生业务闭环。入口源码变化后须重新冻结候选，取得同源正常门禁、四故障、K3 和五目标汇总；本候选已有通过不转移。全部原件保留于 `.cache/m6-native-966abae2/`，未合并主分支、打标签或发布。

该旧 K3 整轮最终用时 31 分 51 秒并 Failure；Intel 同样在入口退出 13，恢复原件同为 `NOT_REQUIRED` 且未进入 lease 准备。双架构留存前置各自的十份 ZIP 均离线重算通过，但没有业务资格。Intel 后补原件、日志及复核保存在 `.cache/m6-native-966abae2/business-intel-failure/`。

## 679354a0 同源故障通过与 Mac D 清单恢复

候选 `679354a097162f4cb24e508f1682ad59ae2363fa462c5eab9494bfdf97eee982` 的[正常 run 49074663601](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49074663601) 成功，用时 42 分 2 秒；[Linux run 49074789088](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49074789088) 成功，用时 12 分 46 秒。双 SDK、双正常 K2a、Windows 与双 Linux 完整收据独立通过，完整 Git 清单保留 23,330 文件。

KF01 `49078469520`、KF03 `49078469948`、KF04 `49078469667` 均整轮 Success，双架构首次故障原件独立通过，用时分别为 1 小时 7 分 57 秒、50 分 2 秒、51 分 10 秒。原 KF02 `49078367720` 保持 Failure：Intel 在认证 K2a 准入失败，只保留通用错误，具体原因未知；随后 Actions artifact 服务五次请求超时，产品与 Keychain/故障均未执行。ARM 首次故障原件独立通过，不能改变整轮失败。

用新独立分支对同一 SHA、同一正常 run 发起一次完整 KF02 dispatch `49079335050`，原轮与其 ARM 恢复不受中断。新轮两架构准入均通过，原准入失败未复现，整轮 Success，用时 1 小时 16 分 42 秒；双 SDK 和双架构首次故障 ZIP 独立配对通过。新原件单独保存于 `kf02-followup-originals/`，不与原 KF02 拼接。四项最终前置依序使用 `49078469520 / 49079335050 / 49078469948 / 49078469667`。

[K3 run 49086114837](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49086114837) 的双 SDK 与认证准入通过，ARM 已实际越过旧 CLI 退出点。原 A→B→A→B 报告为 `PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP`，四阶段、443 个源码绑定核对一致；随后 fixture 在 disabled worker 失败，原状态保留 `FAIL / WORKER_FAILED_disabled_1`。B→D→B 原报告仅为 `RUNNING`，没有任何 stage，命令账本 code 为 null、输出为空；原件未保留其确切终止原因。独立恢复通过，98 个登记 actor 原生缺失，但恢复不改写首次业务失败。[失败复核](evidence/k3-679354a0-d-manifest-failure.json) 保留这些边界、原 ZIP 摘要与完整前置结果。

源码检查发现两个确定缺陷：prepare 为控制报告大小省略完整 D `sourceFiles`，运行阶段却把未恢复的 source 直接传给完整清单校验；后续 gate 则把完整 B 清单当作 D 清单，策略文件的 object/bytes/sha256 必然不同。现在从已摘要绑定且确认未变的完整 B 清单、原 B 策略字节和单一声明策略变更，在内存重建 D 表；计算准确 Git blob ID、字节数和 SHA-256，仅替换该策略项。运行前后和最终 gate 均使用重建表，保留所有文件、模式、父提交、树、单文件 diff、工作区干净和独立对象库要求，不复制第二份大清单或修改原件。

清单校验先拒绝缺失表，再逐行比较，避免断言渲染整棵树；这不能证明旧 worker 是因诊断大小终止。真实 SHA-1/x64 与 SHA-256/ARM 派生测试重现旧缺表和错误 B 表拒绝，验证序列化后恢复的 D 表与真实 Git 派生表完全一致，并拒绝改策略、改非策略源、错提交/树/模式/摘要和重复路径。23,330 项差异测试要求失败诊断小于 4 KiB。Mac D 全套 19 项、Keychain Node 全套 121 项通过，日志为 `.cache/m6-k3-d-manifest-mac-full.log` 和 `.cache/m6-k3-d-manifest-keychain-full.log`。新源码仍须重新冻结并完成同源原生门禁；K3 和五目标资格仍未取得。

该旧 K3 整轮最终用时 1 小时 13 分 8 秒并 Failure。Intel 的 ABAB 原报告也为 PASS，但 D 仍为 RUNNING、零阶段；15 分钟后命令报告 `Mac D command close unconfirmed`。已登记 Node 子进程的 BSD ESRCH 与 `kill(0)=0` 在完整有界重查后仍矛盾，不能证明其缺失。fixture 保留 `NATIVE_HELPER_FAILED_process_1` 和 `GUARDIAN_RESTORE_NOT_CONFIRMED`，独立恢复为 `FAIL_CLEANUP_UNKNOWN / RECOVERY_PREVIOUS_CLEANUP_FAILED`。[Intel 后补失败审计](evidence/k3-679354a0-intel-recovery-failure.json) 保留原 ZIP 和日志摘要；不能用 ARM 恢复通过或后续 D 清单修复改写此结果。

## 01785c4f 四故障通过与业务密文原件留存修复

候选 `01785c4ffe591b8e72774eee1a2de7a265bf402293fe39c9745fdb5c34bfdef4` 的[正常产品 run 49089530568](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49089530568) 成功，用时 51 分 32 秒；[Linux run 49089662271](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49089662271) 成功，用时 10 分 20 秒。双 SDK、双正常 K2a 各 19 份原件与 457 个源码绑定独立通过，Windows 与双 Linux 完整收据独立通过，canonical 全部 23,331 文件匹配。

四组均保留首次 attempt、整轮成功，八份 SDK 和八份故障原始 ZIP 全部独立通过；每架构 457 个源码摘要及正常双 K2a ZIP 绑定一致：

| 场景 | run | 用时 |
| --- | --- | --- |
| KF01 | [49094788804](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49094788804) | 41 分 57 秒 |
| KF02 | [49094447041](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49094447041) | 28 分 43 秒 |
| KF03 | [49094788681](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49094788681) | 47 分 30 秒 |
| KF04 | [49094788955](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49094788955) | 1 小时 15 分 37 秒 |

[K3 run 49101872141](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49101872141) 双 SDK 独立通过、双架构认证准入通过。ARM 的 ABAB 四阶段和 BDB 三阶段原报告均独立重验通过，源码绑定分别为 443/457 项；fixture 为 `PASS_PREPROVISIONED_NATIVE_KEYCHAIN_BUSINESS`，独立恢复通过，137 个登记 actor 均有原生缺失观察。原 D 运行门禁通过，证实本轮 ARM 已实际执行修复后的 D 清单恢复路径。

随后 business-gate 读取 `keychain-roundtrip/darwin-arm64/A-create-unsupported-ciphertext.json` 时失败，closure 未执行。[原件失败审计](evidence/k3-01785c4f-ciphertext-retention-failure.json) 保留确切原 ZIP、原报告和源码绑定。往返执行器把 Python 密文快照写在私有运行目录，收集器却固定从报告目录读取。嵌入报告的快照对象不替代缺失的独立原件；业务 proof、完整 Mac 收据及五目标资格仍未取得。修复冻结时 Intel 仍在 D 构建，继续运行以保留其独立结果。

执行器现把同一个只读 Python helper 的原始快照直接写在 `roundtrip.json` 旁，四阶段使用独占文件名。收集器仍按固定阶段读取并复制原字节；不重新序列化原报告来补造文件，不更改数据库、解密、重置凭据或放宽缺件拒绝。新增回归实际建立 SQLite 数据库、执行生产快照入口和收集路径，验证运行目录与证据目录分离时四份原件仍可逐字节交接、数据库不变、重复写入与缺失原件拒绝。旧目录策略通过模块加载注入重现同类 ENOENT，生产文件不作回退修改。

定向 16 项、完整 Keychain Node 123 项通过，日志为 `.cache/m6-ciphertext-retention-targeted.log` 和 `.cache/m6-ciphertext-retention-keychain-full.log`。旧路径复现保留于 `.cache/m6-ciphertext-old-location-reproduction.log`。源码变更后须重新冻结候选并取得同源正常门禁、四故障、K3 和五目标收据；当前候选原件保留于 `.cache/m6-native-01785c4f/`。macOS 13、正式签名公证、安装器版本比较、自动更新与公开发行资格保持独立待验。

该旧 K3 整轮最终 Failure，用时 1 小时 15 分 7 秒。Intel 的 ABAB 四阶段、BDB 三阶段和独立恢复均经原件复核通过，163 个登记 actor 有原生缺失观察，D 原门禁也通过；随后在相同的密文原件路径失败。双架构均未获得完整 business proof 或 closure。Intel 后补原件与摘要已补入同一[失败审计](evidence/k3-01785c4f-ciphertext-retention-failure.json)，不会用嵌入报告的对象补造独立快照文件。

## b83ca84f 原生前置与一秒期限的浮点比较修复

候选 `b83ca84f69862b834433530461b0a801b455b87398978430d1666817987d0ed2` 的[原产品 run 49105070679](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49105070679) 保持 Failure，用时 34 分 42 秒。Windows NSIS 首次安装以 `0xC0000005` 退出，所有者 Job 已确认清理，WER 查询超时，具体崩溃原因未知；原包未改变，普通和共享产品矩阵通过。原 ZIP、诊断、11 个 Git 源码绑定及首次失败均保留。双 Mac SDK、正常 K2a 各 19 份原件与 457 个源码绑定独立配对通过。

用同 SHA、新独立分支执行一次完整[产品复测 49106629110](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49106629110)，整轮 Success，用时 41 分 31 秒；首次安装器失败未复现。双 SDK、双正常 K2a 和 Windows 完整原生收据独立通过，未重跑或覆盖原 attempt。[Linux run 49105222858](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49105222858) 成功，用时 13 分 2 秒，两份完整收据独立通过，23,334 个 canonical 文件匹配。原件根目录为 `.cache/m6-native-b83ca84f/`。

故障前置继续使用原已完成 run 的双 Mac K2a 原件。现有 `keychain-fault-intake.mjs` 合同核对确切已完成 run/attempt、完整源码、双架构原始证明与恢复，不要求无关 Windows job 成功；Windows 资格独立来自复测收据，没有更改准入合同或改写原产品 run 的 Failure。

KF01 `49108613632`、KF02 `49108394883`、KF03 `49108613559` 的 ARM 首次故障原件均独立通过，各 457 个源码绑定一致；它们的双 SDK 也独立通过。KF04 `49108613585` 的 Intel SDK 通过，ARM SDK 原件却为 FAIL。[SDK 浮点失败审计](evidence/sdk-b83ca84f-deadline-rounding-failure.json) 绑定 ZIP `16674479286`、SHA-256 `9b559d99f15ff2bc028a5f82d6336f66f21bd32e73a49656ec91d59400280a1e`，7 个源码摘要核对一致。

原生进程探针以 0 退出，报告为 `PASS_NATIVE_PROCESS_LIFECYCLE`，但 SDK 校验器把期限相减再与 1 比较。实际首次发现子进程重查记录为 `start=255.0442315`、`deadline=256.0442315`，确为生产公式 `start+1`；跨过二进制指数边界后，相减得到 `1.0000000000000284`，触发误拒绝。原 SDK 仍保持 FAIL，后续内存 ACL 模板、元数据检查、正常 Keychain 与故障准入未获通过，不能只凭探针成功授予完整 SDK 资格。

两个校验分支现在直接比较 `deadline <= min(originalDeadline, startedMonotonic + 1)`，对应生产 Python 已有的期限构造；仍要求结束严格早于期限。生产等待、五次读取上限、原期限和新原生缺失证明均不变，没有增加 epsilon 或放宽为可超过一秒。回归使用该原始浮点数，覆盖后代重查和持有子进程的迟到退出路径，并验证比上限大一个可表示浮点值、超过较短原期限、零窗口及到期完成均拒绝。旧实现两项回归失败，新实现定向 18 项、完整 Keychain 124 项通过；未改写原件的完整进程探针也通过修正后的本地校验，这只是诊断，不改变原 SDK 结果。

源码再次变化后，KF01–KF03 在 ARM 原件已保留、Intel 尚未进入 Keychain 时请求取消，最终均为 Cancelled；取消前阶段记录保存在 `precancel-kf01-kf02-kf03.json`。KF04 最终为 Failure，用时 1 小时 1 分 14 秒；Intel 首次故障原件独立通过，但 ARM 首次 SDK 失败不变，整轮没有双架构故障资格。Intel 原件与独立审查保留于该候选的 `fault-originals/` 和 `kf04-intel-original-review.log`。新候选须重新完成同源原生前置、K3 和五目标收据。复现与回归日志为 `.cache/m6-probe-deadline-rounding-before.log`、`.cache/m6-probe-deadline-rounding-targeted.log` 和 `.cache/m6-probe-deadline-rounding-keychain-full.log`。

## dfa92bf3 四故障通过、K3 首次失败与父链持久化修复

候选 `dfa92bf3d25ef55784de55311d179efb0bc0d8ad340f3e2b2d8f09c68c4edc8c` 的[原正常 run 49112153919](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49112153919) 双 SDK、双正常 K2a 各 19 份原件与 457 个源码绑定独立通过。整轮仍为 Failure（30 分 44 秒）：Windows NSIS 首次以 `0xC0000005` 退出，WER 查询超时，根因未知。[首次失败审计](evidence/windows-dfa92bf3-first-nsis-failure.json) 保留原件与已确认清理。同源码独立[产品复测 49113780981](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49113780981) Success（36 分 33 秒），双 SDK、双正常 K2a 和完整 Windows 收据独立通过；[Linux run 49112308345](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49112308345) Success（13 分 14 秒），两份完整收据独立通过。完整 canonical 清单保留 23,335 文件。

四组故障的八份 SDK 与八份故障原始 ZIP 全部独立核对通过，每架构 457 个源码摘要与正常双 K2a ZIP 绑定一致。它们继续绑定原已完成正常 run `49112153919`，沿用既有正常准入合同；Windows 资格来自独立完整复测，不改写原正常 run 的失败。[前置审计](evidence/dfa92bf3-native-prerequisites.json) 保存确切选择及原件摘要。

| 场景 | 选定 run | 结果与用时 |
| --- | --- | --- |
| KF01 | [49115651638](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49115651638) | Success，1 小时 17 分 32 秒 |
| KF02 | [49115383985](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49115383985) | Success，53 分 25 秒 |
| KF03 独立复测 | [49119731815](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49119731815) | Success，52 分 45 秒 |
| KF04 | [49115652003](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49115652003) | Success，49 分 38 秒 |

KF03 原 run `49115651754` 保持 Failure（1 小时 0 分 19 秒）。ARM 在关闭第一个 Chromium 后，同实例 Camoufox 未在 20 秒内显示 `EXIT_TWO`，16 次读取均为失败 frame、空正文；其余消费者数与实例端口仍符合要求。随后应用退出超时，强制应用主进程及浏览器主进程回收确认。Intel 首次故障原件独立通过，不能替代缺失的 ARM 故障资格。[原失败审计](evidence/kf03-dfa92bf3-first-product-failure.json) 保留原轮与独立复测区别，具体页面失败根因未证明。

[K3 run 49125291221](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49125291221) 最终 Failure（21 分 29 秒）。双 SDK 与两套认证准入均经原件独立复核，每套重验 10 份前置 ZIP。Intel 在私有 Electron 组件检查失败，报告只保留 `runtime-and-network / Error` 与一个已完成检查，原 stderr 仅记字节数。普通、共享浏览器矩阵和 DMG/ZIP 安装通过，组件相关进程及后续矩阵进程回收确认；实际 Keychain 业务未执行。[Intel 组件失败审计](evidence/k3-dfa92bf3-intel-component-failure.json) 保留四个组件源码摘要、两套矩阵各 14 个来源及未变的包摘要，具体根因未知。

ARM 的原正常访问门禁通过，业务 A 阶段完成，B 阶段应用退出。lease 对首次发现的子 PID `10266` 得到 BSD ESRCH、`kill(0)=0`，列出父链后重查以 `DESCENDANT_DURABLE_IDENTITY_CHANGED` 拒绝，原 fixture 保持 FAIL。随后独立恢复通过，76 个登记 actor 的原生缺失观察、空进程组、原配置恢复和私有钥匙串删除均核对。A、B 两份独立密文快照已原样留存在报告目录，说明此前路径修复已到达真实流程；本轮没有完整业务 proof 或 closure。[ARM 失败审计](evidence/k3-dfa92bf3-parent-durability-failure.json) 保留全部原件绑定。失败前登记簿未单独留存，因此不指认哪一个历史父进程具体缺项。

代码在遍历结束后才持久化登记簿；同一次遍历中新发现的应用和 host 虽已通过原生身份、父子关系与 UID 检查，深层子进程的只读重查却可能先读取旧登记簿。新增嵌套应用/host 回归在旧实现重现这一顺序问题。现在对新核验身份及既有固定根 exec 过渡先持久化，再读取更深后代；已有身份只改变 children 快照时仍在整轮结束时落盘。已登记后代的 PID/start/UID/PPID/PGID/executable 变化和重复 PID 拒绝，根进程保留 PPID 约束与固定 Python→Node 过渡。未知子进程仍不登记、不发信号；一秒附加期限、五读上限、新原生缺失证明和最终父快照要求均不变。持久化失败必须在子进程读取前停止。

lease 109 项通过；Python POSIX 151 项中 150 通过、1 条件跳过；Keychain Node 124 项通过。旧实现三项回归失败记录在 `.cache/m6-parent-durable-before.log`。最初定向命令误用了不存在的测试类名，之后完整 lease 范围通过；首次完整 Python 调用被本机 Node shim 阻断两项，固定 Node 22 后通过。日志分别为 `.cache/m6-parent-durable-targeted.log`、`.cache/m6-parent-durable-lease-full.log`、`.cache/m6-parent-durable-python-full.log`、`.cache/m6-parent-durable-python-recheck.log` 与 `.cache/m6-parent-durable-keychain-full.log`。

同源码独立 K3 复测 `49127455965` 在上述新修复确认后、双 runner 均仍处产品步骤时取消，最终 Cancelled（7 分 59 秒）；取消前状态保存在 `business-followup-precancel.json`，双 SDK 原件独立通过，没有进入 Keychain。全部本轮原件保存在 `.cache/m6-native-dfa92bf3/`。新源码须重新冻结并取得完整同源原生前置、K3 与五目标收据；macOS 13、正式签名公证、安装器版本比较、自动更新和公开发行资格继续独立待验。

## 4541ac7a 原生前置通过与业务 B 包 SQLite 摘要修复

候选 `4541ac7ad42ccd616e016e21195c97f9de2ef26966ab004a7e2bdee61ecab404` 的[正常产品 run 49128983894](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49128983894) 整轮 Success（43 分 6 秒）；[Linux run 49129115074](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49129115074) 整轮 Success（14 分 14 秒）。双 SDK、双正常 K2a 各 19 份原件与 457 个源码绑定独立通过，Windows 与两种 Linux 的完整原生收据独立通过，23,340 文件 canonical 清单完全一致。本候选 Windows 首次产品和 NSIS 安装均成功；此前候选的首次安装失败不被改写。

四组故障全部保留首次 attempt，八份 SDK 与八份故障 ZIP 独立通过，统一绑定正常 run `49128983894`。[完整前置审计](evidence/4541ac7a-native-prerequisites.json) 保存源码、run 和原始 ZIP 关系：

| 场景 | run | 结果与用时 |
| --- | --- | --- |
| KF01 | [49133703191](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49133703191) | Success，52 分 42 秒 |
| KF02 | [49133697212](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49133697212) | Success，51 分 10 秒 |
| KF03 | [49133703214](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49133703214) | Success，1 小时 1 分 20 秒 |
| KF04 | [49133703563](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49133703563) | Success，1 小时 12 分 9 秒 |

[K3 run 49141554182](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49141554182) 双 SDK 独立通过，双架构认证准入步骤通过；ARM 的留存准入又以原始 10 份 ZIP 独立重验通过。ARM 实际完成 ABAB 四阶段、BDB 三阶段和独立恢复；原报告均独立复核，146 个登记 actor 原生缺失，D 原运行门禁通过。fixture 中三个 registered-descendant 重查均 resolved；不能据此声称本轮必然触发了新父链持久化后的 listed-child 分支。

ARM business-gate 随后在原 `roundtrip.inputs.candidate.package.packagedSqliteSha256` 处失败：实际为 undefined，预期为原 B 收据的 `f426735b7b1c83f0143fd110f4d18e8fd02d48c5c4ad1b187c13e60f8db6bc31`。53 份已收集原文件与官方 ZIP 字节逐项核对，七份独立密文快照均齐全，已排除上一轮的密文路径遗漏。[SQLite 摘要失败审计](evidence/k3-4541ac7a-sqlite-evidence-failure.json) 保留完整原件绑定与首次失败，原 business proof、closure 和完整 Mac 收据均未生成。

`bInputs` 已实际读取并核对 B 的六份文件摘要，但往返报告仅从通用 `inspectProduct` 证据复制了五项，漏掉 SQLite 原生模块。现由生产 `captureRoundtripCandidatePackage` 再次读取六份文件，核对已准入 B 绑定，并交叉检查通用产品检查的已有摘要，再完整写入同一个 B 包对象；两个 B 阶段与报告输入复用该对象。缺少准入摘要、改动 SQLite 文件、仅重标当前收据或两种检查结果不一致都拒绝；business-gate 的六字段要求保持不变。

新增回归在工作区专属临时目录创建六份真实字节文件，调用生产哈希入口和报告构造，再交给完整 business-gate 合同。它不运行原生 Mac 应用或 Keychain。旧投影的两项回归失败，修复后定向 17 项、完整 Keychain 127 项通过；最终补充临时目录归属断言后，该三项回归再次通过。日志为 `.cache/m6-candidate-sqlite-before.log`、`.cache/m6-candidate-sqlite-targeted.log`、`.cache/m6-candidate-sqlite-keychain-full.log` 和 `.cache/m6-candidate-sqlite-final-targeted.log`。

使用原文件建立仅存在于内存的派生读取索引，已重现原 business-gate 同一行的缺字段错误。仅用于诊断的内存字段补齐及派生哈希更新使其余断言通过；没有保存替代 proof、改写原件或授予旧轮业务资格。修复确认后，ARM 已结束且原件保留，Intel 在 A 包准备阶段、尚未进入 Keychain 时取消，整轮最终 Cancelled（36 分 38 秒），ARM 首次失败仍保留。全部原件与诊断位于 `.cache/m6-native-4541ac7a/`。新源码仍须重新冻结并完成同源正常门禁、四故障、K3 与五目标收据；macOS 13、正式签名公证、安装器版本比较、自动更新和公开发行资格继续独立待验。

## d2c74905 双 Mac K3 与五平台当前范围验收完成

候选 `d2c7490555a1dac2edc1a35ac720f1e2b745b2f2182ce189ea14dd8f41ef023a` 包含 B 包六份实际文件摘要修复。完整 canonical Git 清单为 23,343 文件，SHA-256 为 `5bddf956ee9ce6b947e795510ecc127d230c804ebd4f12aed2bfc1643c342e43`，五份收据逐字节匹配同一清单和锁文件。

首次正常 [49146804918](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49146804918) 最终 Failure（47 分 11 秒）。ARM job 在 15 分 1 秒后因 hosted runner 容量被取消，执行步骤数为零；官方 annotation 为 `The job was not acquired by Runner of type hosted even after multiple attempts`，另有 macOS arm64 容量 notice。Intel K2a 和 Windows 完整收据分别独立通过，不组成双 Mac 前置，也不改变整轮失败。[容量失败审计](evidence/d2c74905-runner-capacity-failure.json)保存确切 run/job 与原文。

使用同 SHA 的独立分支 `ci/m6-recheck/roundtrip-sqlite-evidence-20261214` 启动新正常 [49149800026](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49149800026)，整轮 Success（42 分 57 秒），未重跑或取消首次 attempt。双 SDK、双 K2a 各 19 份原件及每架构 457 个源码绑定独立通过。四故障统一使用这一新正常 run，原件与首次运行分目录保存。

| 场景 | run | 整轮结果与用时 | 独立结果 |
| --- | --- | --- | --- |
| KF01 | [49154528430](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49154528430) | Success，1 小时 2 分 4 秒 | 双 SDK、双首次故障原件 PASS |
| KF02 | [49154528270](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49154528270) | Success，54 分 42 秒 | 双 SDK、双首次故障原件 PASS |
| KF03 | [49154528210](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49154528210) | Success，45 分 27 秒 | 双 SDK、双首次故障原件 PASS |
| KF04 | [49154528653](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49154528653) | Success，54 分钟 | 双 SDK、双首次故障原件 PASS |

[前置审计](evidence/d2c74905-native-prerequisites.json)记录四组八份故障原件与正常前置的绑定。随后 [K3 49161218515](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49161218515) 整轮 Success（48 分 42 秒），两个 Mac 均完成真实 ABAB 四阶段、BDB 三阶段、独立恢复、原 business-gate 和 closure。原门禁没有放宽，双架构均越过上一候选缺 SQLite 摘要的失败点；旧轮失败不被追补。

每个 Mac 的完整原生收据均独立复算通过：ABAB 有 13 次公开路由探测、10 次真实认证成功和 3 次 unsupported 拒绝；BDB 有 12 次探测、9 次真实认证成功和 3 次策略拒绝。每架构 18 份业务审计、7 份密文、10 份前置 ZIP、18 份身份链原件与独立恢复齐全。单独下载的 55 份业务文件以及全部 closure 输入，与完整 bundle 内对应文件逐字节一致。

五目标集合使用 K3 的两份 Mac bundle、首次正常 run 的 Windows 完整 bundle 和 [Linux 49146900825](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49146900825)（Success，10 分 14 秒）的双 Linux bundle。五份原生收据分别通过后，`assemble.py` 组装、`aggregate.py` 独立复算均 exit 0；结果为 `PASS_CURRENT_SCOPE_EVIDENCE`、`fiveTargetCandidateReady=true`，五目标均 PASS，`collectionFailures=[]`、`fatalError=null`，保留 7 个实际受测发行文件。37 份官方 ZIP 摘要已复核；未以正常 gate 模式 Mac 收据代替 K3。

所有原 ZIP、完整 bundle、canonical 清单、五目标集合、逐平台及最终独立报告位于 `.cache/m6-native-d2c74905/`。提交的[最终审计](evidence/d2c74905-five-target-acceptance.json)保留官方 artifact ID/摘要、收据摘要、文件对照结果和发行文件清单；[独立聚合报告](evidence/d2c74905-five-target-independent-review.json)保留各目标的实际门禁结果。复算使用受测提交中未修改的验证器；Windows 工作树仅临时还原其 Git LF 字节并在结束后恢复，未改原始证据。

本次完成的是同源码开发候选的当前原生运行与证据范围，各平台保留自己的真实 run/job。尚未执行单次正式 release workflow；不代表公开发行资格。`minimumOsValidationComplete`、`installerSemverValidationComplete`、`automaticUpdateValidationComplete`、`publicationAuthorized` 均保持 false。macOS 13 依用户安排延期；Developer ID/公证、原登录 Keychain 项迁移与首次系统项创建、全平台安装器版本行为/干净首次 A 安装、自动更新继续独立待验。Windows 手动 NSIS 四次版本往返已有本轮证明，不能外推到上述完整范围。
