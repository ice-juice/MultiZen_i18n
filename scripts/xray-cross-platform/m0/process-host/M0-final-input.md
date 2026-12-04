# M0 生命周期分项最终输入

状态：**生命周期机制分项通过；M0 总体未通过。** 本文用于根任务汇总和修订后续方案，不是 M1/M2 开工许可。生产宿主、relay、业务接入均未在本工作包实现。

## 1. 已复核的原生 CI 证据

CI run：<https://github.com/ice-juice/MultiZen_i18n/actions/runs/47002890781>。提交：`e42feaf4b9e480e3cbb2bf7c6822a7cce7c7a3197b59b0227b6004b071a116a0`。

已读取根任务下载并校验摘要的原始 JSON，独立复核精确场景集合、重复项、每项结果、清理、guardian、代码摘要和 core 资产锁定值。复核记录：[lifecycle-ci5-verification.json](../../evidence/m0/process-host/lifecycle-ci5-verification.json)；下载记录：[verified-downloads.json](../../evidence/ci-runs/47002890781/verified-downloads.json)。

共同源码绑定：

- `posix_probe.c`：`7e565cc340062c806393da7f1c5891fef64bf9532402156a87d4ba87da103839`。
- `run_probe.py`：`c7eed889d56b96ca56fa779f76b9a991f69e02494613e5d533e0589d58555e7d`。
- 四个平台均报告运行期间源码未变、退出码 0、未超时、精确矩阵与汇总一致，core 摘要匹配 M0 资产锁定候选。

| 平台 | 实际环境 | 场景结果 | 清理中位/P95/最大值 | 原始报告 |
| --- | --- | --- | --- | --- |
| macOS arm64 | Darwin 25.6.0 arm64 | 19 类 × 20 次，380/380 | 26 / 269 / 282 ms | [process-host.json](../../evidence/ci-runs/47002890781/darwin-arm64/ci/darwin-arm64/process-host.json) |
| macOS x64 | Darwin 24.6.0 x86_64 | 19 类 × 20 次，380/380 | 26 / 319 / 349 ms | [process-host.json](../../evidence/ci-runs/47002890781/darwin-x64/ci/darwin-x64/process-host.json) |
| Linux x64 | Linux 6.8.0-1073-azure x86_64 | 13 类 × 20 次，260/260 | 1 / 201 / 201 ms | [process-host.json](../../evidence/ci-runs/47002890781/linux-x64/ci/linux-x64/process-host.json) |
| Linux arm64 | Linux 7.0.0-1020-azure aarch64 | 13 类 × 20 次，260/260 | 1 / 200 / 201 ms | [process-host.json](../../evidence/ci-runs/47002890781/linux-arm64/ci/linux-arm64/process-host.json) |
| Windows x64 | 原宿主 / Node 22.23.5 | 20 轮 × 3 项原有检查，全通过 | 每轮合计 500–609ms，不能与单故障清理耗时比较 | [process-host.json](../../evidence/ci-runs/47002890781/win32-x64/process-host.json) |

POSIX 共 1280 条场景记录和 1280 条清理确认。两个 macOS 报告各有 300 条 guardian 身份记录，均有有效身份并已停止；Linux 不以 guardian 字段的默认真值宣称存在或验收了 guardian。Windows 是既有 Job Object 宿主的单独基线，不能混成 POSIX 场景数量。

注：探针为故意放大的启动竞态设置了 200ms 窗口，因此这些耗时不是生产性能承诺。macOS 的 `before_pdeath` 只是共用的历史阶段名称，该平台实际执行 gate/guardian 分支，不使用 Linux prctl。

## 2. 这些结果证明什么

证明固定官方 Xray 与本次原生探针在上述实际平台上的父进程/宿主强杀、启动窗口、管道 EOF、普通外来端口保护，以及 macOS 单独 guardian 强杀等机制可行。ready 场景包含真实 core 监听归属和 SOCKS 问候。

每个非 foreign 场景要求实际故障投递成功、原身份停止、端口可重新 bind+listen、外来监听保留，并在同一 5 秒故障预算内完成。foreign 场景要求实际配置已发送、宿主拒绝 ready、已知 core 身份保留且被回收，不会因未知身份或自然早退错误通过。

本轮修正同时证明了两项原方案必须吸收的原则：进程非执行与 socket 可复用不能当成同一个瞬时事件；已经可信建立的启动身份不能被晚到的零值观测覆盖。Linux x64/arm64 原生报告分别出现 19/15 条需要后续端口检查的情况，说明等待条件不是只为某个平台特判。

## 3. 不能据此关闭的事项

- 旧探针是 core 直接监听 SOCKS TCP，**不是**后续 host TCP → core 私有 UDS 的新拓扑。1280 条通过不能直接作为新生产 relay 的通过数量。
- 默认 POSIX core 的 REUSEPORT 共绑风险已由独立真实运行证明；普通 ADDR 外来监听负例不能覆盖另一可复用监听者。
- `customSockopt=0` 配置虽通过校验，真实 Linux 5/5 仍共绑，因此不是保护策略。
- 本次 CI 的 private-entry 在四平台均为 `UDS_READY_TIMEOUT`，总 gate 仍是 FAIL。Socks 入站不支持 UNIX network 的根因已经由根任务定位，后续正在验证 HTTP UDS 路线；本文不把待修复路线写成可交付。
- 这不是两浏览器、VLESS/TLS/REALITY 业务传输、安装包、原生 relay、所有最低系统版本或任意 PID 复用竞态的验收。签名、存储、ABI 各自证据由对应工作包汇总。

本地 WSL/Alpine 的 260 条只是补充调试证据，不代替上面的原生 Linux CI。先前强制超时负例绑定旧候选，保留作 harness 修复证据，不能伪称所有新拓扑都已完成取消回收。

## 4. 方案优化输入

1. 保留官方 core，Windows 继续原 SOCKS/Job Object 路径。POSIX 评估由原生 host 单独持有 REUSEPORT=0 的 TCP 入口，core 在私有 UDS 上提供 HTTP CONNECT。
2. POSIX endpoint 明确标为 `http`，不能仍标 `socks5` 让调用方猜测。已有普通 HTTP 隧道路径可复用，详见 [HTTP endpoint 影响评估](posix-http-endpoint-impact.md)。
3. 先 fork gated core 与 guardian并完成监管 armed，再创建 host 独占 listener，消除 core/guardian 继承它的主要窗口；每连接核对 UDS peer PID/UID 和代次。
4. core 死亡时 host 关闭 listener 和已有连接，停止服务不能仅等待 core PID 消失。新 native relay 的 FD、半关闭和背压必须重新验证。
5. M0 先关闭 HTTP UDS 的配置、正向传输、端口两向竞争、身份可观察性等可行性问题，再修订阶段范围和估算。不得将 Python 可行性脚本直接作为 M2 产品实现。

## 5. M2 必须补齐的详细场景

下列是原生实现后的退出条件，当前均不得用旧 1280 条数据代验。故障矩阵延续每阶段每类至少 20 次，明确 candidate/core/host/OS/架构；业务共享集成与 M3/M4 对应交叉验收，不提前计为产品通过。

| 编号 | 场景与注入点 | 必须观察的结果 |
| --- | --- | --- |
| N01 | fork core 前、core gate 等待、guardian armed 前后、TCP bind 前后、UDS ready 前后分别退出应用/强杀 host | 只回收本代次，入口和接受的 fd 释放；不留下晚启动 core，5 秒预算覆盖全部清理 |
| N02 | 启动时枚举 FD；在 fork 到 exec 的故障窗口终止 host | TCP listener 只由 host 持有；core/guardian 没有副本；配置与应用生命管道没有无关写端 |
| N03 | 监管未 armed 时尝试连接；core 未完成 peer 校验时发送请求 | 不出现不受监管入口，不提前 accept/转发或发送代理成功响应 |
| N04 | foreign ADDR/ADDR+PORT 先在；host 入口先在后启动另一默认 Xray | 两个方向都排他；读回 host REUSEPORT=0；失败者清理不损伤原持有者及其已有连接 |
| N05 | 多条连接及并发实例使用真实 UDS | 每条连接 peer PID/UID 匹配所属 core；不能以同 UID 或一次初始校验代替后续校验 |
| N06 | 受控错误 PID 的 UDS 服务替换、可用环境下错误 UID、旧代次连接 | 未验证对端得到零业务字节；新连接失败关闭，不转 TCP 直连，不杀冒充服务或新代次 |
| N07 | UDS 长路径、目录权限错误、符号链接/路径替换、遗留 socket/lock | 失败可解释；只清理已确认归属的本次资源；不扩大删除或扫描清理 |
| N08 | 真实 HTTP CONNECT：IPv4、域名、IPv6 authority；响应头与首段数据同包到达 | 隧道建立与字节衔接正确；域名保持远端解析语义，不丢首个 TLS/业务字节 |
| N09 | 非 2xx/407、格式错误/超长响应头、配置错误、核心未就绪 | 拒绝 ready 或连接；有界读写；错误分类准确，无自动换路/直连 |
| N10 | 双向二进制、大于缓冲上限的分段 payload、同时上下载 | 长度和摘要完全一致，生产缓冲上限有效，不因一次 send/read 假定全量传完 |
| N11 | 客户端先 FIN，服务端等 EOF 后再返回数据 | 上行 EOF 与完整下行响应均保留，不提前同时关闭两个方向 |
| N12 | 服务端先 FIN，但继续读取客户端长时间上传；双端交错 FIN | 不用固定短 join 截断合法反向流；停止/取消仍能有界打断 |
| N13 | 小 socket buffer、受控慢读/慢写、连接满额 | 实际产生背压，内存和连接数有界；监管事件不被阻塞的写操作饿死 |
| N14 | core 在 accept 前、UDS connect/peer 校验后、传输中死亡 | host 立即停止接收并关闭入口/所有 relay；旧代次租约失效；不留看似可用的 TCP 端口 |
| N15 | guardian 在 gate/ready/传输中死亡；host 在同阶段强杀 | 存活监管者清理 core，host 所有入口/已接受 fd 释放；foreign 服务保持 |
| N16 | 传输中显式停止、主程序正常退出、取消、启动超时 | 在统一预算内停止线程/事件源/子进程，不无界 wait，不把未释放状态标为 stopped |
| N17 | 端口冲突与重试、故障回调晚到、实例快速重启 | 只有确认旧尝试已回收才重试；可信非零身份保留，旧回调不得操作新代次 |
| N18 | 连续启停与失败循环后 FD/线程/进程/UDS 节点数量检查 | 没有持续增长；未知或不可观测不能当作通过；任务所有权外资源不受影响 |
| N19 | 共享租约、双层代理、程序下载/更新重定向与 Range | 使用显式 HTTP endpoint，保持同 socket 链式握手与 generation；关闭一个消费者不影响其他消费者 |
| N20 | 独立打包目录、签名后产物、真实客户端桥接路径 | native host 与 core 的摘要/协议一致；Windows SOCKS 基线不退化；包内结果另归 M4/M5，不由源码探针代验 |

入口本地 ready 与远端节点连通性必须分开。Windows 可以继续 SOCKS greeting；POSIX HTTP 路线需要定义不依赖公网 VLESS 成功的本地就绪检查，避免把启用实例改成必须先打通远端节点。真正的 HTTP CONNECT/VLESS 可达性由显式线路测试与集成验收证明。
