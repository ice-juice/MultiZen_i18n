# M0 进程探针独立只读评审

日期：2026-12-03。评审对象为 `m0/process-host/posix_probe.c`、`run_probe.py` 及 Linux 已生成报告。评审者未改动这些文件，发现均已发送给作者。此文只评审 M0 机制证据，不批准产品宿主或跨平台功能发布。

## 结论

探针确实枚举 Linux 13 个、macOS 19 个不同场景，运行的是已校验官方 Xray core，不是假进程替身。首次评审发现故障交付未断言、矩阵只计数及超时清理缺失，作者已修改关键断言和清理路径。复测曾出现 259/260（端口重新绑定失败），已保留失败并独立校准测量方法；最新本地 Linux 正向 260/260、故意超时负例和所属进程消失证据已复核。相关本地阻断已关闭，下一轮 CI 仍需绑定最终 runner 元数据版本及原生 macOS 分支。

macOS 的 libproc/kqueue 字段与 Apple 公开头文件一致，未发现明显 API 拼写错误。原生编译、监听字段字节序和实际退出通知仍必须以 macOS CI 结果为准。

## 首轮发现及处理状态

| 编号 | 等级与发现 | 状态/闭合条件 |
| --- | --- | --- |
| PR01 | 阻断该用例证据：先设置 injected=true，再调用无返回值的 owned_kill；目标未知、已退出或 kill 失败也可能称故障已注入 | 作者已改为返回布尔值并要求 faultDelivered；评审读取的 260 项报告中非 foreign-port 场景全部为真 |
| PR02 | 阻断聚合结果可信度：Python 只核对 13/19×N 总条数；重复一个场景补齐条数仍可 PASS，summary 计数未核对 | 已静态复核修正：精确 `(scenario, phase, iteration)` 集合、无重复、summary/exitCode 一致、guardian-kill 对应身份记录检查；待最终运行报告绑定 |
| PR03 | 阻断异常测试路径：subprocess.run 超时只结束直接进程；WSL 直接进程是 wrapper，不能据此证明 native suite 已停。编译/超时异常也未落 FAIL 报告 | 已增加 controller 身份事件、协作 terminate、FAIL 报告和未验证清理标记；仍需故意触发 timeout/清理的独立证据，不能仅据 wrapper 或 summary 出现即标所有子进程已消失 |
| PR04 | 负向用例证据偏弱：foreign-port 原先只要求没有 ready；exec 提前失败也可能满足 | 作者已增加 configForwarded、readyRejected 和 core PID 断言；已核对当前报告 20 项均满足 |
| PR05 | 启动身份失败：identity 返回 0 时不能与 start=0 视为有效身份相等，尤其 guardian 清理分支 | 已静态复核修正：child/guardian 身份读取失败拒绝启动并处理尚未 reap 的直接子进程，guardian 清理比较显式要求非零 |
| PR06 | 证据边界：身份读取后再 kill 仍存在 TOCTOU；当前没有实际 PID 快速复用故障场景 | 不能声称“已验证 PID 复用安全”；原生产品阶段需审查父子生命周期、未 reap 约束及精确进程身份策略 |
| PR07 | 证据边界：测试输入不含凭据 canary，host 继承测试控制器环境，协议为 SOCKS+blackhole | 不能用于证明 R06 的完整凭据/宿主环境隔离，也不能证明 VLESS、双浏览器或程序路由 |
| PR08 | 修正过程中发现的控制器死亡竞态：suite fork 后才在子进程读取 expected_controller=getppid()，父若已死会错误接受 reaper | 已立即通知作者并静态复核修正：suite 父进程 fork 前捕获自身 PID，子进程与继承值比较；超时终止路径仍需实测 |

PR01/PR04 的已核对报告为 `evidence/m0/process-host/linux-x64.json`，绑定 C 源码 SHA-256 `faac6bdf3fa38d87c10cb4448e13fb51e3b30296842ab7540beb654f45d06bfb`，Linux `6.18.58.1-microsoft-standard-WSL2 x86_64`。后续源码修正必须重跑，不能把此报告冒充修正后源码结果。

PR02 已作只读反例验证：把当前报告 cases 改为首条的 260 份重复副本，旧的计数/all-pass 判断仍为 true，而唯一组合只有 1 个。实际报告本身没有重复，260 条均唯一；反例证明的是验证器缺口，并非指控已有结果伪造。

后续 259/260 失败为 `host-kill / ready / iteration 11`：core 已停止、`cleanupMs=1`、`portReleased=false`。评审之后只读查询该本地端口已无匹配 socket，但这不能反推失败当时一定是 TIME_WAIT。合理的修正方向是在捕获当时 LISTEN/TIME_WAIT 状态后，以 Xray/Go 一致的 SO_REUSEADDR 语义验证可重新 bind/listen，同时保留进程已停止、原监听不再存在、活跃外来监听不能被认领的断言；不能删除端口验收来获得绿灯。

### 修正后本地闭合复核

最新 `linux-x64.json` 绑定 C SHA-256 `e0d85f627de74daacbe8de4e00f590aeb6500bb93efff31470bddd6b9ce01ac5`，260 个唯一场景全部通过，`exactScenarioMatrix` 与 `summaryCountsMatchCases` 均为 true，260 条 caseCleanup 全部 confirmed。独立校准记录 TCP state 6、普通 bind errno 98、SO_REUSEADDR bind+listen 成功；20 项活跃外来监听负例仍通过。先前失败保存在 `linux-x64-port-rebind-failure.json`。

`linux-x64-timeout-injection.json` 故意在 4.5 秒停止，结果为 FAIL、矩阵不完整；`timeoutCleanup.signalDelivered/verified/controllerExited/controllerCleanupCompleted` 均为 true。`timeout-verification.json` 的报告摘要与实际文件一致，独立记录 controller/app/host/core 四个本次身份均 missing。此处 PASS 表示负向测试正确失败且清理完成，不表示被打断的部分矩阵通过。此前 WSL 读取不到 controller 导致未验证清理的失败同样保留。

本地正反证据实际 runner 摘要为 `8f690f76be19e90c940fb491892be70baffb48804bc32ad16f7548a5e4005f40`。作者随后只新增 runner 自身摘要元数据，最终 runner 为 `c7eed889d56b96ca56fa779f76b9a991f69e02494613e5d533e0589d58555e7d`；不把旧报告伪称最终 runner 的运行记录，最终版本由下一轮 CI 验证。PR01–PR05、PR08 在上述本地范围闭合；PR06、PR07 仍为明确范围边界。

## 场景覆盖核对

Linux 的 13 个场景为：

- app-kill/host-kill 各覆盖 parent_watch、before_pdeath、gate_waiting、config_waiting、ready，共 10 项。
- ready 后 stdin-eof、host-term、foreign-port，共 3 项。

macOS 额外 6 项为：app-kill/host-kill 于 guardian_waiting，以及 guardian-kill 于 guardian_waiting、gate_waiting、config_waiting、ready。

`parent_watch / before_pdeath / gate_waiting / guardian_waiting` 使用人为延迟，使控制器能够在指定边界注入故障；config_waiting 使用不完整输入保持等待。它们证明列出的离散故障点，不构成对所有指令间窗口的穷尽竞态证明。尚不包含 core 自行崩溃、身份真实复用、配置上限/缺换行、guardian SIGTERM、监管者全部同时强杀或任意孙进程树。

ready 场景不只看事件文本：控制器另查监听 PID 归属并做真实 SOCKS 问候；结束后检查进程身份/非执行状态和端口可重新绑定。外来监听是控制器拥有、且显式不传给 app 的 socket，能证明探针不误认/关闭该监听；它不是另一个用户 Xray 服务，因此不应称为 v2rayN 或真实外部进程共存验收。

## 描述符、配置与启动顺序

静态检查认为以下安排合理：

- 内部新建管道设置 FD_CLOEXEC；core 在 exec 前将专用配置读端放到 stdin，stdout/stderr 改为 `/dev/null`，使用空环境。
- guardian 在 fork 后关闭配置写端、启动 gate 写端和应用 stdin，避免其存活导致配置 EOF 或启动门禁失效。
- core 先 setsid 并通知 setup，再等待启动 gate。macOS host 等 guardian armed 后才释放 gate；guardian 未准备完成时 core 不接收服务配置。
- host 强杀发生在 guardian 建立之前时，gate 写端关闭与 getppid 检查阻止子进程继续正常启动。guardian armed 之后则由它监控 app/host 的退出并清理 core。
- 配置只经管道，事件只打印 PID、启动时间和阶段；现有 fixture 没有真实秘密。静态检查未发现把配置写入 argv 或普通 stdout 的路径。

需要保持的限制：guardian 使用 kqueue 通知，但 kqueue 不会在 guardian 自身被杀后执行清理；依靠仍活着的 host 检测 guardian 死亡。macOS 上同时强杀全部监管者仍不在本期保证内。

## macOS API 核对

只读对照 Apple 公开 XNU 头文件，以下标识和嵌套字段均存在：

- `proc_pidinfo(pid, PROC_PIDTBSDINFO, ...)` 与 `proc_bsdinfo.pbi_start_tvsec/pbi_start_tvusec`。
- `PROC_PIDLISTFDS`、`PROX_FDTYPE_SOCKET`、`proc_pidfdinfo(..., PROC_PIDFDSOCKETINFO, ...)`。
- `socket_fdinfo.psi.soi_proto.pri_tcp.tcpsi_ini.insi_lport` 与 `insi_laddr.ina_46.i46a_addr4.s_addr`。
- `EVFILT_PROC`、`NOTE_EXIT`、`TCPS_LISTEN`。`proc_pidinfo` 和 `proc_pidfdinfo` 在公开头中标注自 macOS 10.5 可用，不是本次虚构 API。

引用：

- <https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/bsd/sys/proc_info.h>
- <https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/libsyscall/wrappers/libproc/libproc.h>
- <https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/bsd/sys/event.h>
- <https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/bsd/netinet/tcp_fsm.h>

上述是公开源码接口核对，不能代替目标 SDK 编译和目标内核运行。最终 M0 判断应使用作者修正后的源码摘要、完整精确矩阵校验、成功及失败路径清理证据、两种 macOS 架构的原生运行结果。
