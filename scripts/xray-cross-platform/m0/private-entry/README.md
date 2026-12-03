# M0 私有 UDS 与独占 TCP 入口可行性探针

背景：官方 Xray 的 TCP listener 默认启用 SO_REUSEPORT，不能只凭“自身 PID 持有端口”排除其他同配置 listener 共绑。当前候选是官方 Xray 的 **HTTP 入站**仅监听任务私有 Unix Domain Socket，由独立 TCP relay 使用 `SO_REUSEADDR=1 / SO_REUSEPORT=0` 持有应用回环入口。宿主只转发字节，不做 SOCKS/HTTP 协议翻译；后续业务需显式使用 HTTP endpoint，Windows 既有 SOCKS 路线独立保留。

原 SOCKS UDS 候选已被 CI5 四平台及本地真实 core 否证：通用 JSON 层接受 Unix 路径，但锁定 core 的 SOCKS `Network()` 仅返回 TCP，而 nil-PortList 的 UDS worker 要求协议声明 UNIX。结果是 core 存活且配置合法，却没有 listener。旧源 SHA、四平台 CI 引用和本地失败均保留，见 [SOCKS 候选否证](../../evidence/m0/private-entry/socks-uds-rejected-source.json)。这不是 stdin EOF 或 chmod 问题，不能靠延长等待修复。

这里只提供 Python 可行性探针，**不是原生生产宿主，也不是完整父死亡/guardian/崩溃窗口验收**。既有 C 进程监管实验独立保留，M2 需要集成原生 relay 后重新验证生命周期和 FD 继承。

## 运行

依赖只有 Python 3.9+ 标准库和已验证的本机架构官方 Xray。macOS 另读取本机 Xcode CLI SDK 的 `sys/un.h`，执行 `/usr/bin/xcrun --show-sdk-path` 定位；不下载、修改或编译系统组件。

```sh
python3 scripts/xray-cross-platform/m0/private-entry/run.py \
  --core .xiaojiu/xray-cross-platform/assets/linux-x64/xray \
  --expected-sha256 e87bce586acdb9136aa5b1f1d9c8db9f1ea1d145b6d86368c7f6f662f9f6a66d \
  --output scripts/xray-cross-platform/evidence/ci/linux-x64/private-entry.json \
  --iterations 5
```

其他平台从 `scripts/xray-cross-platform/m0/asset-lock.json` 取对应平台的 `upstreamExecutableSha256`，不能使用另一架构摘要。结果 0 只表示 `PASS_PRIVATE_ENTRY_WITH_UPSTREAM_LIMITATION`，2 表示失败或 NOT_RUN；Windows 明确 NOT_RUN，不执行 core。该成功状态包含已测出的官方 core 端到端半关闭限制，不能简写为“全部网络语义通过”。

## 每轮五项检查

1. 在 `/tmp` 创建全新 0700 短目录，Xray HTTP 入站使用绝对 `c.sock,0600`、省略 port；检查 socket 类型、属主、0600，并直接 UDS 执行 CONNECT 与真实完整数据往返。
2. 经独占 TCP relay 执行真实 HTTP CONNECT，仅访问本探针的回环 TCP 服务，发送 70,144 字节包含所有字节值和 UTF-8 的负载，验证分块响应逐字节一致。HTTP 200 仅是握手，不等于目标已可达。
3. 对已核对身份的私有 UDS 发送 origin-form `GET /`，`allowTransparent=false` 应返回 HTTP 400 与 Content-Length 0；该本地 ready 检查不请求出站目标。
4. 外来 fixture 使用 `SO_REUSEADDR=1 / SO_REUSEPORT=1` 先监听：relay 必须以 EADDRINUSE 拒绝，原 listener 仍能返回验证标记。
5. relay 先就绪：另一个未经修改、使用默认 TCP socket 选项的官方 Xray 必须因 address-in-use 退出；原 relay 随后仍完成完整 SOCKS 数据往返。

默认 5 轮共 25 个 transportChecks。另执行下述独立 20 个官方基线观测和 10 个 relay 半关闭正例；三组分开计数。报告验证场景集合/唯一性、每轮精确清理以及本进程 FD 数无增长。FD before/after 必须都实际观测为整数且 after 不大于 before；未观测时标记 `NOT_VERIFIED`、`noGrowth=null` 并使总结果 FAIL。四份源码摘要在运行前后保持一致才可通过。

socket 选项写入仍为 REUSEADDR=1、REUSEPORT=0；读回按布尔语义校验 REUSEADDR 非零、REUSEPORT 严格为零。XNU `uipc_socket.c` 的 `sogetopt` 对这些选项返回 `so_options & sopt_name`，`socket.h` 将 REUSEADDR 定义为 0x0004，因此启用后的原始读回可为 4，而非 Linux 常见的 1。报告保留 `relayOptions` 原始数值及 `relayOptionsNormalized`；失败消息也带两者。此修正只移除错误的跨 OS 数值假设，两类真实端口竞争断言不变，不能仅凭非零选项宣布端口排他。

## 端到端半关闭限制与 relay 语义分层

原 HTTP 严格端到端探针真实执行结果为 20/25，5 次半关闭失败，且直接 UDS 对照同样失败；原报告 [linux-http-uds.json](../../evidence/m0/private-entry/linux-http-uds.json) 与 [对应源码摘要](../../evidence/m0/private-entry/http-strict-half-close-source.json) 保留，不改成 PASS。

为区分 relay 回归和既有 core 限制，`direct_baselines.py` 在每轮独立运行 HTTP UDS 直连、HTTP TCP 直连、SOCKS TCP 直连、HTTP UDS 经 relay 四条链路。每条先完成同一 70,144 字节普通往返，然后上传完整 payload 并 SHUT_WR，请求目标在收到 FIN 后回复摘要。只有协商和上传成功、目标完整 payload 摘要匹配、目标观察 EOF、且客户端在**清理关闭之前**的 `response_length` 阶段收到明确 EARLY_STREAM_EOF，才归类 `KNOWN_UPSTREAM_LIMITATION`；任意超时或连接错误均不能归类为该限制。

25 次独立对照（含 5 次诊断性 `downlinkOnly=2`）显示：四种默认入口都在约 1 秒后整连接关闭，目标收到 FIN 后发送的响应回不到客户端；把 policy 改成 2 秒只会推迟关闭，不会获得半关闭支持。该结果与锁定源码 freedom 在请求 EOF 后设置 DownlinkOnly 超时、未对目标执行 CloseWrite 一致。policy 诊断保留在 [基线报告](../../evidence/m0/private-entry/linux-official-half-close-baselines.json)，不会作为额外近似场景扩大 CI 必选矩阵。

同一 Relay 的 FIN 行为由独立 `controlled_uds.py` 子进程证明，仍使用真实 peer PID/UID 检查，**不使用 Xray**：客户端先 FIN 后子进程返回摘要；服务端先 FIN 后客户端等待 3.2 秒继续上传，子进程核对完整摘要并观察请求 FIN。5 轮共 10 个正例。它只能证明 relay 双向 FIN，不会把官方 core 的端到端失败改成支持。

schema v2 的关键字段：

- `transportChecks.status=PASS_HTTP_UDS_ROUTE_FEASIBILITY`：25 项 HTTP UDS/真实数据/本地400/双向抢占检查。
- `relayHalfClose.status=PASS_RELAY_HALF_CLOSE`：独立子进程的 10 项双向 FIN 正例。
- `upstreamLimitations.status=KNOWN_UPSTREAM_LIMITATION_CONFIRMED`：20 项官方入口观测及每轮一致性比较。
- `officialCoreEndToEndHalfClose.supported=false`，并标记不计入通过的 transport case。
- 总状态只可为 `PASS_PRIVATE_ENTRY_WITH_UPSTREAM_LIMITATION`，仍不构成原生宿主、TLS/VLESS 或完整产品验收。

## 私有连接身份与所有权

- Linux 使用 `SO_PEERCRED` 的 12 字节 `pid:int32, uid:uint32, gid:uint32`。
- macOS 先读取本机 SDK 验证 `SOL_LOCAL=0` 和 `LOCAL_PEERPID=2`，PID 取 4 字节 `pid_t`；UID/GID 通过标准库 ctypes 调用系统 `getpeereid`，不猜测 xucred 布局。
- 每条 UDS 连接均先检查 peer PID 等于这轮刚创建且仍存活的 Xray 进程、UID 等于当前用户，然后才转发任何 TCP 字节。单独检查一次 ready 不能替代这一步。
- 官方 core 字节在运行前后核对固定摘要；配置只含无凭据的本机 SOCKS/freedom fixture，经 stdin 传递，没有公网节点、UUID、用户环境或全局网络设置。
- 每轮拥有自己的 core、relay socket、目标 socket、线程及全新目录。finally 先关 relay/所有连接，再终止并 reap 自己创建的 core，最后只清理本轮已知 socket/lock 文件与目录。失败会记录清理缺口，不对外部进程按名称操作。

源代码依据见 [UDS 决策输入](../assets-signing/private-uds-decision-input.md)；后续原生 FD 与 guardian 顺序约束见 [原生接入评审](../process-host/private-entry-native-review.md)。特别是原生 host 必须避免 TCP listener 被 core/guardian 继承，ready 中 TCP 监听者也将是 host 而非 core；这些不能由本 Python 探针代验。

## 明确未覆盖，须由 M2 闭合

- 没有强制小 socket buffer 或 slow-reader 场景，不能宣称背压已经验证。
- 每连接 PID/UID 拒绝逻辑已实现，但没有注入错误 peer 的负例。
- Python relay 没有 core-exit watcher。core 死亡后的新 UDS 连接会被拒绝，但 TCP listener 本身不会自动关闭；不能宣称 core 死亡立即关闭入口已验收。
- 独立 UDS fixture 已测两种 FIN 顺序和服务端 FIN 后延迟 3.2 秒继续上传；更长连接、满缓冲、多并发及生产原生实现仍需 M2 独立覆盖。

若首次原生半关闭检查失败，应补充直接连接同一 Xray UDS 的对照，再区分 relay 缺陷与 core 行为限制；保留现有断言及失败结果，不提前删掉验收条件。

## 当前证据

本地已在 WSL Linux x64 用固定 SHA 的官方 core 完成 [分层验证报告](../../evidence/m0/private-entry/linux-http-layered.json)：transport 25/25，relay FIN 10/10，官方限制观测 20/20，FD 4→4、全部自有进程/连接/临时目录清理通过。解释器通过官方 Alpine `apk fetch` 仅下载并解包到任务私有临时目录，没有安装系统包或更改 WSL；[解释器来源与包摘要](../../evidence/m0/private-entry/linux-isolated-python.json) 已记录。

该证据仅覆盖 Linux 内核与传输机制，不能代验 glibc 桌面产品或 macOS。新 HTTP 分层候选仍需四平台原生 CI；旧 CI5 的 SOCKS UDS 超时和严格 HTTP 半关闭失败都保留，未被覆盖或计入新候选成功。
