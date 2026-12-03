# M2 进程适配器与原生宿主协议

状态：M0 CI #7 与 M1 五平台原生 gate 已通过，M2 正在实施。本文件冻结 M2 接口和验收范围；实现和分项证据持续更新，不能仅凭本契约宣称整个 M2 已验收。

设计依据：[修订开发方案](../../../docs/xray-cross-platform-development-plan.md)、[M0 结果](../m0/RESULTS.md)、[原生 FD 与 guardian 审查](../m0/process-host/private-entry-native-review.md)。本契约落实 M0 已证实的 HTTP UDS 路线；官方 core 端到端请求 FIN 限制继续保留，不由 relay 自身 FIN 通过替代。

## 1. 资产组合与适配器输入

与 M1 的 `asset-contract.mjs` 及 `VerifiedXrayAssets` 一致：

| 目标 | 宿主文件 | host.protocolVersion | entryProtocol | 对外 TCP 所有者 |
| --- | --- | --- | --- | --- |
| win32-x64 | `XrayHost.exe` | 1 | socks5 | 官方 core，受 Job Object 监管 |
| darwin-arm64/x64、linux-x64/arm64 | `xray-host` | 2 | http | 原生 host，官方 core 只监听私有 HTTP UDS |

协议版本与入口协议是严格组合，不允许通过参数将 POSIX v2 改回直接 core TCP，也不允许把 HTTP endpoint 标成 socks5。guardian 是同一 POSIX 宿主 binary 的内部 fork 角色，不新增单独下载或可替换的 executable。

M1 `verifyXrayAssets()` 返回的 `platformKey/version/corePath/hostPath/entryProtocol/hostProtocolVersion/manifestSchemaVersion/coreSha256/hostSha256/integrity` 是适配器输入。适配器在每次真正 spawn 前使用当前有效验证结果；它不能仅凭 manifest 字段或一次旧缓存宣称文件尚未变化，也不能自动降级协议。v2 存在但损坏时不读旧清单绕过。

M2 拟暴露三个职责明确的调用，名称可在编码时适配，但语义不得变化：

- `checkConfiguration(assets, buildConfig, {signal, deadline})`：同一监管路径完成本地 `xray run -test`，不创建公共 TCP，不进行公网探测。
- `startOwned(assets, buildConfig, {generation, signal, deadline, requestedPort})`：返回真实 endpoint、角色身份、失效信号及关闭句柄。
- `stopOwned(handle, {deadline})`：只在清理确认后 resolve；超时或身份不确定返回明确清理失败，不无界等待。

`buildConfig` 是应用的受控配置构造函数：得到 host 准备出的 `udsPath` 后生成本代次 HTTP UDS 入站与现有 VLESS 出站。它不接受 renderer 任意宿主参数或任意配置全文，也不把 guardian、临时路径或 PID 写入业务数据库。Runtime 保存本代实际 endpoint；`inspect/acquire` 返回该值，继续保留共享消费者和 generation 语义。

## 2. 原生命令行

POSIX v2：

```text
xray-host serve --core <已校验绝对路径> --parent <直接父PID> --generation <UUID> --port 0
xray-host check --core <已校验绝对路径> --parent <直接父PID> --generation <UUID>
xray-host --version --json
```

`--core`、父 PID、随机 generation 和测试端口不包含 VLESS UUID 或节点配置。禁止 shell、任意额外 core argv、动态 module、env 透传开关和 renderer 自选路径。`--core` 必须是本次已验证资源目录中的预期文件；参数重复、未知项、非法 PID/UUID/数字均在 fork 前拒绝。

`serve --port` 默认且生产固定为 `0`，由 host 对 `127.0.0.1:0` **一次 bind 并持续持有同一个 socket**，通过 getsockname 返回实际端口。这样消除当前 app allocate→close→core bind 的竞争窗口，也不需要 POSIX 全局 reserved 端口集合。指定 `1..65535` 仅供显式受控测试或未来已定义的管理入口；本期 UI 不提供固定端口。`check` 不接受 port。

`--version --json` 只返回单行 `{ "hostProtocolVersion":2,"entryProtocol":"http","platformKey":"linux-x64","modes":["serve","check"],"capabilities":["prepared-identities","inspect"] }` 等本机构建身份，退出 0，不 fork、不读取配置、不下载或连接网络。它用于诊断和原生验收，不替代文件摘要、格式、架构和运行功能检查。新构建的宿主必须自报与manifest严格一致的target/protocol/entry组合，并具备check能力；缺字段或不一致不能默认为支持。

只读身份观察：`xray-host inspect --pid <N> --start <保存的十进制身份>`，合法参数返回单行 `{ "pid":N,"start":"<实际身份>"或null,"status":"same-running|same-stopped|different|missing|unknown" }` 并退出0。权限不足、不同UID或不能确定的查询为unknown，不能当作死亡；同UID实际身份变化才为different，不杀进程、不扫描其他PID。Linux start为/proc启动tick、macOS为启动微秒，跨平台不可混比。Windows对应入口为`XrayHost.exe --inspect <N> <start>`，JSON相同。

Windows v1 保留现有 `XrayHost.exe <xrayPath> <parentPid> <port>` 与 ready 单行格式，由独立 legacy adapter 分支解释；不得把 v2 的 prepared 等消息假定为旧宿主已支持。M2在同一个C#宿主新增以下显式入口，保留serve协议1：

```text
XrayHost.exe --serve <已校验xrayPath> <直接父PID> <port>
XrayHost.exe --check <已校验xrayPath> <直接父PID>
XrayHost.exe --version --json
XrayHost.exe --inspect <N> <保存的十进制FILETIME启动身份>
```

新Windows宿主自报 `hostProtocolVersion:1`、`entryProtocol:"socks5"`、`platformKey:"win32-x64"`、`modes:["serve","check"]`、`capabilities:["started-identities","inspect"]`。新事件入口提供可信started角色身份，legacy serve argv/stdout保留。真正旧的v1宿主可能完全不支持version/check；它仍能被M1兼容读取，原serve基线仍须通过，但adapter必须明确报告check受限，禁止裸spawn `-test`作隐式回退。

新的`--serve`和`--check`先输出`{"started":true,"host":{"pid":101,"start":"<FILETIME>"},"core":{"pid":102,"start":"<FILETIME>"}}`；serve随后输出`{"ready":true,"pid":102,"host":<同一身份>,"core":<同一身份>}`，check完成验证及清理后输出`{"checked":true,"pid":102,"host":<同一身份>,"core":<同一身份>}`。Windows身份为进程创建时间的十进制FILETIME字符串；ready/checked的core.pid必须等于pid，所有角色身份必须等于started，host.pid必须等于实际spawn PID。旧位置参数入口仍只输出旧ready格式，不得混用两套解析顺序。

Windows通过`CreateProcessW`的`PROC_THREAD_ATTRIBUTE_JOB_LIST`在创建时原子加入KILL_ON_JOB_CLOSE Job，`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`只继承所需stdin/stdout/stderr管道端，关闭原先`Process.Start`后再AssignJob的未监管窗口。无法建立原子Job归属时失败关闭，不回退到裸启动；输入配置之前先建立监管及started身份。

## 3. 状态、启动顺序与凭据隔离

POSIX 主链为：参数验证 → 创建本代目录/管道 → fork gated core → guardian armed → prepared → 收到完整配置行 → 创建独占 listener（serve）→ 释放 gate/发送 core 配置 → 私有 peer 与本地协议检查 → ready → 运行 → 关闭/回收 → terminated。

1. 验证 `getppid()` 与声明 parent 一致，保存 parent/host/core 的不可空启动身份。每次观测缺失不能覆盖此前可信身份；没有建立身份时不得进入 prepared/ready。
2. host 自行在可信短临时根创建随机目录，设置并核对 0700/当前 UID，路径不能含逗号；UDS basename 固定 `core.sock`，最终字节路径小于 100。目录描述符及元数据由 host 持有，不能由应用提前占位创建 UDS server。
3. **prepared 之前禁止读取任何 stdin 配置字节，包括预读到缓冲区。** 此时先 fork gated core、fork macOS guardian，并确认监管 armed。若 host 先读配置再 fork，guardian 即使关闭配置 fd 也会继承包含凭据的内存页，因此不允许该顺序。
4. core 子分支只保留配置读端与 gate 必需端；立即关闭应用生命 stdin 及无关 stdout/stderr/管道。guardian 从未取得配置正文或其内存，关闭配置两端、应用生命管道、core gate 无关端以及协议 stdout。
5. Linux core 在 exec 前设置 PDEATHSIG/SIGKILL并与 **fork 前保存的 host PID** 比对；host 监测应用死亡。macOS guardian 在独立进程组外用 kqueue 监测应用/host，host 同时监测 guardian。先完成双方握手，再发送 prepared。
6. host 读到完整合法长度的一行配置后，serve 模式创建外部 TCP：IPv4、127.0.0.1、SO_REUSEADDR=1、SO_REUSEPORT=0，getsockopt 读回并持续持有 fd；fork 早已结束，core/guardian 不可能继承该 listener。bind/listen失败不释放 core gate。
7. 释放 gate 后 core exec；host 通过独立 pipe 写配置并关闭该 **core 配置 pipe**。写入由非阻塞/有界循环处理，不能因超过内核 pipe 容量在 gate 之前死锁。应用→host stdin 此时仍打开，承担生命通道。
8. UDS 出现后 lstat 核对 socket 类型、当前 UID、0600；每次 connect 都用 SO_PEERCRED（Linux）或 LOCAL_PEERPID+getpeereid（macOS）核对本代 core PID/UID并复查身份。任何客户端字节在该检查前不得进入 UDS。
9. 本地 HTTP 检查发送固定 origin-form `GET / HTTP/1.1`、数字回环 Host 与 Connection:close，要求锁定 core 的空体 400 响应；该分支不 dispatch outbound。只有本地准备完成才 ready、开始 accept/relay。HTTP CONNECT 的200不能当远端线路成功，真实 payload 属于线路测试。

host/core/guardian 均禁止特权转换；POSIX 可执行文件 setuid/setgid 位在预检拒绝，exec 后身份必须保持。Linux 子分支应使用 `PR_SET_NO_NEW_PRIVS` 防止 capability/setuid 引发隐式权限提升，并核对与 PDEATHSIG 的组合；macOS 保持同 UID 的已验证普通文件。源资产权限和签名不替代进程身份检查。

## 4. JSON Lines 消息契约

stdout 仅协议消息，不混入 core 输出或日志。每条 UTF-8 JSON 以 LF 结尾，最大 4096 字节，总协议输出最大 16384 字节；仅Windows输出允许LF前单个CR，字节上限仍包含该CR，POSIX输出保持严格LF。解析器支持分片及多行同块，但拒绝乱序、重复、未知type、字段类型错误和额外非空文本。协议字段中的 pid 为正整数，启动身份使用字符串，避免 JS 大整数精度丢失。所有平台输入配置都保持严格LF，不因此接受CRLF配置。

以下仅是字段示例，具体数字不是有效运行证据：

```json
{"protocolVersion":2,"type":"prepared","mode":"serve","generation":"<uuid>","host":{"pid":101,"start":"<identity>"},"core":{"pid":102,"start":"<identity>"},"guardian":{"pid":103,"start":"<identity>"},"udsPath":"<private-directory>/core.sock"}
{"protocolVersion":2,"type":"ready","mode":"serve","generation":"<uuid>","pid":102,"host":{"pid":101,"start":"<identity>"},"core":{"pid":102,"start":"<identity>"},"guardian":{"pid":103,"start":"<identity>"},"entryProtocol":"http","listenHost":"127.0.0.1","port":43210,"listenerOwnerPid":101}
{"protocolVersion":2,"type":"terminated","mode":"serve","generation":"<uuid>","reason":"STOP_REQUESTED","exitCode":0,"retryable":false,"cleanupConfirmed":true}
```

Linux `guardian` 必须为 null；macOS 必须为可信对象。`pid` 在 ready 中明确等于 core.pid，仅为现有 UI/状态语义兼容；它不表示 TCP listener owner。`listenerOwnerPid` 必须等于 host.pid，而 host.pid 必须等于 adapter 实际 spawn 得到的 PID。所有消息 generation 必须与本次启动一致，不能接受某个旧宿主晚到消息。

prepared 不提供可用 endpoint，也不代表配置已校验或实例就绪。adapter 验证 udsPath 是本次 host 创建的短绝对路径、无逗号/控制字符、固定 basename/私有目录元数据后，调用受控 buildConfig并发送一行**原始 Xray JSON 配置**。host 只做长度/行边界与生命周期控制，不实现 VLESS JSON 解释器；配置唯一入站/路径/protocol/allowTransparent:false 由应用受控 builder校验，core `-test`校验语法。

checked完整字段为`protocolVersion/type:"checked"/mode:"check"/generation/host/core/guardian/valid:true/pid:core.pid`，角色结构与ready一致。成功checked仅在core正常验证退出并完成收尾后产生；adapter仍要求最终terminated成功，不把单独一条checked等同整个check调用完成。

输入配置正文最大 65536 UTF-8 字节（不计结尾 LF），允许一次，禁止 CRLF歧义、空行、第二份配置或配置后任意数据。配置错误或额外输入是协议失败，不执行远端请求，不原样记录内容。接收循环必须边读边计数，不能先 ReadLine 到无界内存再检查。

停止使用关闭应用→host stdin（EOF）；没有 `stop` JSON 命令，避免把生命信号与第二份配置混淆。配置行发出后立即 EOF 在 serve 模式意味着停止/取消，**不是**“配置已写完可继续运行”。核心配置 pipe 的 EOF 由 host 自己管理，两条管道不可混用。

成功 serve 顺序最多为 prepared → ready → terminated；启动失败可能只有 terminated 或 prepared → terminated。成功 check 为 prepared → checked → terminated；check不会发 ready 或 endpoint。任何异常终止未能输出最终消息时，adapter 必须走身份/端口收尾观测，不能从一个 exit code 猜 cleanupConfirmed。

stderr 只允许无配置、无UUID、无私有路径的短枚举诊断，adapter 读取上限4096字节并丢弃余量或结束异常协议；用户错误由受限 reason/errorCode映射。core stdout/stderr默认丢弃，测试专用诊断不得成为生产配置/凭据日志。

## 5. 本地 check 模式

check 使用相同的私有目录、core gate、Linux父死亡机制/macOS guardian、输入限制和身份记录。fork/armed后发prepared，应用按其udsPath生成配置；core执行 `run -test -format=json -c stdin:`，不创建公共TCP、不接受客户端、不发起线路探测。

应用写一行配置后保持生命stdin；host向core配置pipe写完后关闭该pipe，等待core退出。core返回0并完成所有清理后发 `checked`（`valid:true`）和terminated0；无效配置返回受限错误及非零退出，不把 raw core错误/配置全文传至UI。check的prepared/core PID仅供监管，不能被放入实例running map。

check工作阶段（含version与资产复核）最多5秒，另预留最多5秒清理，默认单次操作总上限10秒；超时有界清理并报告CHECK_TIMEOUT，不重试为另一端口。M3可以将check与serve各自独立的UDS路径视为同构配置：唯一差异为本次受控私有路径，出站节点快照相同；不能缓存旧节点revision的check结果给新节点使用。

Windows新`--check`入口创建Job Object并启用KILL_ON_JOB_CLOSE，使用原子JOB_LIST/HANDLE_LIST启动core `run -test -format=json -c stdin:`，在写配置前完成Job归属与父进程/生命stdin监管并输出started完整身份。adapter发一行配置后保持生命stdin；宿主只关闭core配置pipe，等待验证退出，再关闭Job并确认core回收。成功输出含同一host/core身份的checked后退出0；失败不输出checked，使用明确非零码（参数2、父进程3、监管4、配置8、清理11、校验超时12）。新的check输入也按64KiB字节数限制，不能沿用旧ReadLine的字符长度作为字节上限。

runtime schema2对应新构建Windows宿主，必须经过version与check功能验收。legacy schema1旧资源仍可读且原serve可启动；若旧host无check能力，独立check调用返回`XRAY_HOST_CAPABILITY_UNAVAILABLE`。M2可在兼容启动分支仅依赖旧host已经受Job监管的serve/config解析来完成启动校验，但必须显式标记“旧宿主无独立check”、补回归并保持ready仅在实际服务就绪后产生，不能宣称旧host实现了新check协议。

## 6. 截止时间、退出码与可重试条件

所有预算用 monotonic 时间；生命周期控制事件优先于网络I/O。prepared/输入等待、check、ready和清理均不得无界等待。适配器`options.deadline`是含清理的整个操作hard deadline，从version/资产复核开始计时；工作阶段提前预留清理预算，默认serve总15秒（最多10秒工作+5秒清理）、check总10秒（最多5秒工作+5秒清理）。调用方更早deadline优先，预算不足不得延长或虚报清理成功。ready成功后的实例生命周期不再受启动deadline限制，后续stop使用新的清理deadline。

| 阶段 | 上限/约束 |
| --- | --- |
| prepared及读取一行配置 | 从spawn算起最多5秒；不足正文、缺LF或应用EOF立即失败/取消 |
| check core执行 | 配置完整后最多5秒，且遵守调用方更早deadline |
| serve本地ready | 适配器从version/资产复核起工作最多10秒（host自身从spawn起最多10秒）；actor未就绪、UDS或本地HTTP检查失败都不发布ready |
| 应用整个启动循环 | 总30秒、最多5次，只有明确安全重试才开始下一次；准备/失败清理时间也算在总预算中 |
| 正常停止 | 先停止入口和连接，2秒协作期后升级终止；故障到所有owned身份/入口清理总上限5秒 |
| UDS connect / 本地HTTP检查 | 单步最多2秒并受ready总预算限制 |

POSIX v2退出约定：

| code | reason类别 | 是否重试 |
| --- | --- | --- |
| 0 | STOP_REQUESTED、CHECK_PASSED | 不重试 |
| 2 | ARGUMENT_INVALID、PROTOCOL_INVALID | 不重试 |
| 3 | PARENT_INVALID / PARENT_EXITED | 不重试，应用消失时完成清理后退出 |
| 4 | SUPERVISION_UNAVAILABLE | 不重试 |
| 6 | CORE_EXEC_FAILED / RESOURCE_UNAVAILABLE | 不重试 |
| 7 | PRIVATE_PEER_MISMATCH / LISTENER_OWNERSHIP_FAILED | 不重试 |
| 8 | CONFIG_INVALID / CONFIG_INPUT_LIMIT | 不重试 |
| 9 | PORT_BIND_CONFLICT / STARTUP_TIMEOUT | 只有下述严格条件允许 |
| 10 | CORE_EXITED / GUARDIAN_EXITED / HOST_INTERNAL | 不重试 |
| 11 | CLEANUP_FAILED | 不重试且不能标stopped |
| 12 | CHECK_TIMEOUT | 不重试 |

code9 **不是单独的重试授权**。只有最终reason为PORT_BIND_CONFLICT、尚未ready、cleanupConfirmed=true、host确实以9退出、调用未取消、旧代次身份与已创建资源已收尾，且调用总预算仍允许，才能选择新端口重试。STARTUP_TIMEOUT用9便于分类但retryable=false；未知结果、缺失终止消息、身份不确定、清理失败都禁止自动重试。指定端口的竞争测试不换端口偷过，原样返回冲突。

port0生产路径不再有“先释放再抢占”的常见冲突，不能保留无条件重试五次制造重复实例。Windows legacy9保持已知兼容语义并单独回归，适配器不得把POSIX严格字段检查套到旧stdout假装已具备。

## 7. 关闭与清理失败的业务可见性

停止/故障的第一步是撤销入口可用状态、停accept、关闭listener及当前relay，随即使本代租约失效；接着结束core、guardian并回收私有目录。只有确认宿主及子角色原身份停止、owned listener不存在、文件清理完成，才报告cleanupConfirmed=true。

正常终止由host回收直接子进程；host被SIGKILL时Linux父死亡机制/macOS guardian回收core，TCP及accepted fd由内核随host关闭。adapter不得按名称扫描进程、凭持久化PID杀进程或清理别人的端口。每次发送信号都必须使用本次握手保存的身份，已确认为另一个进程的PID不能杀；查询不可用则失败关闭。

core进入僵尸/非执行状态和socket可重新绑定可能存在时间差。验证在同一5秒预算内等待，保留进程停止时间、端口释放时间及首末errno；不得为了通过释放检查开启SO_REUSEPORT，也不得把外来进程后来占用端口解释成可以杀它。

若清理失败：适配器reject XRAY_CLEANUP_FAILED，保留仅供本次清理诊断的handle/身份记录，实例对外failed且不可inspect/acquire，不自动启动新代次。应用`closeAll`必须有总deadline并汇报残留证据，不无界挂起。持久化enabled与用户停止意图由现有业务服务处理，但任何分支不能把未清理成功标成成功停止或悄悄改为直连。

Linux无guardian的host被SIGKILL后，core由父死亡机制回收，但UDS路径可能残留。仍存活的adapter获准受限收尾：先用只读inspect确认所有原角色停止，再比对prepared保存的目录dev/ino/uid及ready时已确认socket/lock的元数据，仅unlink固定`core.sock`/`core.sock.lock`并rmdir空目录。未知条目、替换inode、查询不确定或ready前尚未获得可信文件身份时返回CLEANUP_FAILED，不猜删、不递归、不扫/tmp。macOS guardian可在core仍活着时以peer核验捕获自己需要的socket身份，无须接触配置正文。应用和host同时强杀的组合不保证主动删除残留文件，不能把文件残留误报成活跃listener。

## 8. 原生 relay 的有界实现契约

POSIX使用单线程非阻塞poll/kqueue等有界事件循环管理控制管道、父/guardian/core事件、listener与连接；不创建每连接fork，不调用shell/lsof，不进行host侧DNS解析。guardian不参与业务数据转发。

首版拟定资源上限：每host最多128对TCP/UDS连接（含正在建立者），每方向64KiB缓冲，总payload缓冲上限16MiB；入站backlog128，单轮最多接受16条新连接，每轮每方向最多处理64KiB，然后重新检查死亡/取消事件。低RLIMIT_NOFILE时降低可用并发或明确拒绝启动，不能提高系统限制。达到上限立即关闭新连接，不破坏已有连接，不无界排队。

poll睡眠不超过100ms且不得超过最近deadline。慢写达到缓冲上限就取消对应读兴趣，用可写事件继续；处理部分read/write、EINTR、EAGAIN、ECONNRESET和SIGPIPE。客户端EOF只在该方向缓冲排空后shutdown对端写侧，另一方向继续到EOF或显式取消。不得用“另一方向3秒/10秒没结束”截断生产合法长上传；测试超时与生产协议语义分开。

每次UDS连接完成后验证core peer身份再开始转发，错误对端得到零业务字节。core死亡/guardian死亡/应用EOF必须即刻关闭入口与所有连接，不被堵塞写、连接洪峰或一条异常帧饿死。公开入口不解析HTTP；本地ready的固定400烟测由适配器/初始化例程完成，不变成通用代理实现。

这些初始常量需在M2背压与资源测试中验证，变更必须同步文档和证据。M0已知官方freedom的端到端FIN限制继续按四路径基线单独记录，不能把native relay自身双向FIN成功扩大为官方core支持。

## 9. 原生编译与 M1 finalize 的衔接

拟议统一构建入口：

```text
node apps/desktop/scripts/build-xray-host.mjs --platform <darwin|linux> --arch <x64|arm64> --output <task-staging>/host-build/xray-host
```

入口由M2实现，不是当前可运行命令。必须显式指定目标，首版只接受运行平台/架构与目标一致的原生编译；不静默交叉编译。macOS使用已确认SDK/最低系统版本，Linux记录compiler/libc依赖及最低运行基线；C11、优化与警告选项一致，协议2及目标身份编译固定。构建器不下载系统工具、不修改全局PATH或用户依赖、不隐式签名或发布。

输出真实host二进制及构建receipt：target、源码/编译器/编译参数摘要、protocolVersion2、entryProtocol http、未签名host摘要、是否经过原生 smoke。新目录若已有不同内容则拒绝覆盖，写临时文件后原子命名；权限0755、无特权位。不生成占位host欺骗M1 verifier。

M1 prepare-staging结构：`release/xray-staging/<runId>/<platformKey>/upstream/xray`、`package/xray/`、`prepare-receipt.json`。M2把真实host交给资产流程 `finalize --host <built-host>`；finalize负责读取实际target、摘要/格式和严格字段组合，不用一次`--version`输出替代功能验收。

macOS内层最终签名完成后再记录runtime core/host字节摘要，再封装外层应用；guardian同一binary无需独立清单条目。宿主源码/构建receipt不混入最终资源包。运行时清单沿用M1 schema2：`host{file,sha256,protocolVersion}`、`core{file,sha256,upstreamSha256}`、`entryProtocol`、签名模式及来源；不为协议设计擅自添加M1 parser尚未认可的字段。

## 10. M2 退出矩阵

详细场景沿用 [N01–N20清单](../m0/process-host/M0-final-input.md)，并补充本协议具体门槛：

| 组 | 必测场景 | 完成证据 |
| --- | --- | --- |
| 协议 | prepared前不读配置、分片输入、同块多消息、超64KiB、缺LF、额外配置、乱序/重复ready、错误generation/PID/path | 不泄密、严格拒绝、所有失败均回收；可信身份不被晚到零值覆盖 |
| port0 | 多实例同时bind0、生命周期期间持有同fd、两方向ADDR/ADDR+PORT竞争、指定端口冲突 | endpoint真实端口/owner一致，foreign仍服务，无allocate释放窗口 |
| check | 合法/非法配置、5秒超时、应用/host/guardian在check阶段死亡 | 无公共TCP、无外部请求、配置pipe EOF与生命stdin不同、无残留core |
| 启动故障 | 每个平台在fork/gate/guardian armed/prepared/config/listener/UDS/ready窗口故障，各类至少20次 | 同5秒预算内原身份/入口释放，未授权资源不受影响，safe retry条件准确 |
| FD与凭据 | core/guardian的fd列表、进程内存继承顺序审查、argv/env/log/temp canary | guardian不继承配置内存/pipe；core无外部listener副本；凭据不出现在argv/env/日志/磁盘 |
| peer | 每连接真实PID/UID、错误同UID进程、路径替换、旧代次/不可观测身份 | 验证前零业务字节；不接受只匹配UID；不杀冒充或新代次进程 |
| relay | 大payload精确摘要、两方向半关闭、慢读/小buffer背压、并发上限、部分写/取消 | 有界内存、无截断、控制事件不饿死；core/guardian死即关闭listener和所有relay |
| 清理失败 | 超时、目录替换/意外文件、权限错误、协议终止消息丢失 | XRAY_CLEANUP_FAILED、无假stopped、无自动重启、无扩大删除 |
| 集成 | 明确HTTP endpoint进入现有HTTP CONNECT上游、Windows v1原SOCKS、共享租约与旧代次失效 | 不改业务节点存储，不绕过现有路由、不自动直连；产品级验收仍归M3–M5 |
| 产物 | 原生五平台候选、协议自报/实际握手一致、签后摘要、完整代码与test receipt | 不以静态格式通过代运行，不复用不同source/core/OS的历史报告 |

M2通过的是新拓扑与原生宿主，不直接继承M0旧core TCP探针的1280条通过数。任何缺失项明确保留未验收；M1资产/格式通过本身不会自动开放POSIX产品支持。
