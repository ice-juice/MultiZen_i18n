# M0 macOS 端口重绑定：只读源码核对

日期：2026-12-03。目标：为 Run `46993127517` 的 5 秒回收检查准备诊断依据，不预判该轮结果，不修改进程探针或放宽断言。

## 已确认的源码事实

使用已核实存在的精确 raw URL 小范围读取 9 个文件，没有克隆上游仓库。文件 URL、内容 SHA-256 和所审阅探针摘要见 `evidence/m0/assets-signing/socket-source-audit.json`。

| 层 | 精确版本及位置 | 事实 |
| --- | --- | --- |
| Xray TCP 入站 | commit `676eaf66f8f05d4d558ee7a74b4736623d3feeb9`，`app/proxyman/inbound/worker.go:141`、`transport/internet/tcp/hub.go:53` | TCP worker 经传输 listener 到 `internet.ListenSystem`；普通未设 FinalMask 的路径使用系统 listener |
| 默认系统监听 | 同 commit，`transport/internet/tcp_hub.go:87`、`system_listener.go:89` | `ListenSystem` 转到 `effectiveListener.Listen`，TCP 分支将 `lc.Control` 设为 `getControlFunc` |
| Go 类型 | 同 commit，`common/net/system.go:13` | `ListenConfig` 是标准库 `net.ListenConfig` 的类型别名 |
| Go BSD 默认选项 | Go `go1.27.3`，`src/net/sockopt_bsd.go:41–44` | TCP listener 默认设置 `SO_REUSEADDR=1`，此函数未设置 SO_REUSEPORT；同文件 multicast 的 REUSEPORT 不是 TCP 默认路径 |
| Go 操作顺序 | 同 Go tag，`src/net/sock_posix.go:147–168` | 默认 listener 选项 → 调用 Control → Bind → Listen |
| Xray 额外选项 | 同 Xray commit，`transport/internet/system_listener.go:23–39` | `getControlFunc` 在可选 SocketConfig 之外，无条件调用 `setReusePort(fd)`；调用处没有处理它返回的 error |
| Darwin 实现 | 同 commit，`transport/internet/sockopt_darwin.go:296–300` | `setReusePort` 请求 `SO_REUSEPORT=1` |
| Linux 实现 | 同 commit，`transport/internet/sockopt_linux.go:242–246` | 同样请求 `SO_REUSEPORT=1` |
| 当前探针 | `posix_probe.c` 的 `bind_socket`/`loopback_socket` | 重绑定启用 SO_REUSEADDR，明确不启用 SO_REUSEPORT |

因此，“探针与 Go 默认 TCP 选项一致”成立，但不能据此说“与 Xray 完整监听选项一致”：Xray 还尝试开启 SO_REUSEPORT。源码只能证明请求行为；由于调用处忽略 helper 的返回错误，目标机是否实际开启仍须运行时观测，不能仅凭源码断言每次都开启成功。

精确核心参考：

- [Xray system_listener.go](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/transport/internet/system_listener.go)
- [Xray sockopt_darwin.go](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/transport/internet/sockopt_darwin.go)
- [Go BSD 默认选项](https://raw.githubusercontent.com/golang/go/go1.27.3/src/net/sockopt_bsd.go)
- [Go TCP bind/listen 顺序](https://raw.githubusercontent.com/golang/go/go1.27.3/src/net/sock_posix.go)

## 探针描述符继承路径

静态追踪尚未发现 host/guardian 可以继承 core **随后才创建**的服务监听 FD：

1. 控制器选候选端口的临时 listener 在 fork app 前关闭；外来 fixture listener 在 app 子分支显式关闭。
2. host fork core 时，core 只持有配置/门禁/setup 管道及测试输入输出。core 要等待启动 gate，之后才 exec 官方 Xray 并创建 TCP listener。
3. guardian 在 host 中 fork，且发生在 gate 释放之前。它不能反向继承另一个 core 进程之后才打开的 FD。
4. guardian 显式关闭配置写端、gate 写端和应用 stdin；core 在 exec 前替换 stdin 和 stdout/stderr。内部管道 FD_CLOEXEC 防止旁路继承。
5. SOCKS handshake 客户端 socket 在 ready 后由控制器创建并在返回前 close；创建时本次 app/host/core/guardian 已完成 fork，因此也不会被它们继承。

这降低了“guardian 持有继承的 Xray listener 导致端口不释放”的解释可信度，但不替代运行时 FD 取证。仍需区分没有进程持有的 TCP 内核连接状态、其他未知监听者和不同 socket 复用策略；进程退出和相同选项下立刻可绑定不是同一个观测。

## 仍是待证假设

- macOS 在 core 强杀后的已接受连接/关闭状态，结合 REUSEADDR 与 REUSEPORT 的差异，可能使仅 REUSEADDR 的控制 socket 在 5 秒内仍不可重绑。当前没有该失败瞬间的 TCP 状态及实际 sockopt 值，因此不能称其已被证明。
- 存在未纳入已知 PID 集合的实际监听者，也会造成重绑定失败；仅 knownListener=false 无法排除此可能。
- 控制器握手双方的关闭先后、core 正常退出与 guardian SIGKILL 的时机差异，可能解释只有 host-kill/ready 稳定出现问题；必须用独立实验比较，不能仅凭时序推断归因。

## 如果 5 秒后仍失败，下一次应收集什么

1. 在失败时刻保存该端口的 IPv4/IPv6 LISTEN 与非 LISTEN 状态、四元组和存在的所有者；同时保存已知 app/host/core/guardian 身份状态及仍存活者的 socket FD。只查询本任务端口，不终止外来进程。
2. 在真实 Xray ready 时记录其 listener 的实际 `SO_REUSEADDR/SO_REUSEPORT` 选项；用 libproc 可得信息或专门受控机制验证，不把源码请求直接视为内核实际值。
3. 独立 socket 夹具比较 server 的 ADDR-only 与 ADDR+PORT、正常关闭与 SIGKILL、是否完成握手、客户端先关与服务器先关。重绑定分别测 ADDR-only 和 ADDR+PORT，并记录首次 errno 与首次成功时间。保持原 5 秒用例结果，不用新夹具替换失败记录。
4. 若使用真实 Xray 再启动证明可复用，必须先独立证明旧进程/旧监听消失，再检查新 PID 与唯一监听归属；不能只看一个新的 listen 或 SOCKS 握手成功。

## 与安全验收相关的额外待证项

当前 foreign-port fixture 只有 SO_REUSEADDR。它能证明普通占用端口未被认领，却不能外推到另一个也启用 SO_REUSEPORT 的 Xray。源码推导出一种待测情况：同 UID 两个 listener 可能共享端口，而 `owns_listener` 只证明本 PID 拥有监听，不证明唯一拥有者，握手也可能分流到另一个进程。

应另加隔离的“外来 fixture 显式 ADDR+PORT”负例，要求识别冲突且不终止外来进程。在这个风险尚未实测前，不能直接给正式重绑定判定加 SO_REUSEPORT 以换取绿灯。上述是源码导出的待证风险，不是已经观察到的产品漏洞。

本审计没有修改 C、运行新的 socket 夹具、改变超时预算或影响当前 CI。当前轮的通过/失败及根因以其实际原生报告为准。
