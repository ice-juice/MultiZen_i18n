# M0：独占 TCP 入口 + core 私有 UDS 的原生宿主评审

状态：设计与验证要求，尚未实现生产 relay。对应新路线的 Python 可行性结果由 `m0/private-entry` 工作包单独交付；这些结果不能替代原生 C 生命周期、签名或产品验收。

后续 M0 修订：固定 core 的 SOCKS 入站不支持 UNIX network，原 SOCKS UDS 探针未建立 worker。候选改为 POSIX HTTP UDS，业务 endpoint 明确为 `http`，Windows 保留 SOCKS。以下所有私有传输步骤均以该修订为准；本地 ready 与远端 HTTP CONNECT 可达性不能混为一个条件。

## 为什么需要改变入口归属

锁定的官方 Xray 26.11.9 在 POSIX TCP listener 上最终开启 SO_REUSEPORT。独立实测默认配置 5/5 与已有 ADDR+PORT fixture 共绑；请求 customSockopt=0 的合法配置也 5/5 共绑，两个 socket inode 不同。仅验证 core PID 拥有监听不足以证明入口独占；ready 时一次枚举也不能阻止另一 listener 在其后加入。

新路线的明确职责为：host 拥有唯一的外部 `127.0.0.1` TCP listener，显式保持 REUSEPORT=0；官方 core 只提供私有文件系统 UDS listener。host 在验证 UDS 对端确实为本代次 core 后转发字节流。原生 host 因此增加可靠 relay 职责，需要单独评估工作量，不能视为原方案的文件名替换。

## 推荐启动顺序

1. host 验证上级身份与自身资源，创建权限 0700 的随机代次目录以及 close-on-exec 的配置、gate、监管管道。此时尚未创建外部 TCP socket。
2. fork core 子进程，先设置 Linux 父死亡机制或等待 macOS 监管握手，在私有 gate 上阻塞；创建可信的非零 PID/启动身份记录。任何读取失败都不能提前进入 ready。
3. macOS fork guardian。它仅接收应用/host/core 的身份和必要的清理信息，关闭继承的配置写端、应用输入及无关 fd，先完成 kqueue 监测并返回 armed。Linux 按已有父死亡机制完成相应保护。
4. **在 core 和 guardian 已 fork 且监管已 armed 后**，host 创建 TCP socket，显式 REUSEPORT=0，完成 bind+listen。这保证它从创建起只由 host 持有；不再依赖稍后的 exec 去关闭继承副本。冲突则关闭 gate 并回收本任务子进程，不能结束竞争 listener。
5. 发送仅含本次配置的 stdin 数据并释放 core gate，让 core 建立 HTTP UDS。host 在有界时间内连接 UDS并验证对端 PID/身份；HTTP 本地烟测必须另行验证其不会触发外部请求，不能用公网 CONNECT 成功作为本地启用条件。
6. 所有本地准备条件满足后才发布 ready 并开始用户态 accept/relay。TCP 入口在监管 armed 后才出现，因此即使连接进入内核 backlog，也不能绕过监管建立窗口；core 未验证前不能转发或提前返回代理成功响应。

若实现因其他约束必须先创建 listener 再 fork，FD_CLOEXEC **不足以消除 fork 到 exec 前的继承窗口**。core 与 guardian 子分支必须第一时间显式关闭入口 fd，并补充该窗口 host 强杀测试。优先选择上面的“fork 后创建入口”顺序，避免引入本可消除的持有者。

## FD 和身份约束

| 资源 | 正常持有者 | 禁止保留的副本 |
| --- | --- | --- |
| 外部 TCP listener | host | core、guardian、其他子进程 |
| 接受后的 TCP 连接 | host 的有界 relay | core/guardian 继承副本 |
| 每连接 UDS client | host | guardian；后续 fork 的子进程 |
| UDS server | 官方 core | host 不预先创建 server 再把 fd 传入，否则对端身份语义会变化 |
| 明文配置管道 | host 写、core 读，发送后关闭 | guardian、外部命令、日志 |
| 应用生命管道 | host 读、应用写 | core/guardian 的无关副本；否则 EOF 可能被延迟 |

UDS 客户连接每次都核对 peer PID，而非只做启动时校验。Linux 采用 SO_PEERCRED；macOS 需验证 LOCAL_PEERPID 的实际可用性。仅 getpeereid 的 UID/GID 不足以区分同一账号下的不同实例。peer PID 必须等于该代次 core，并结合保存的启动身份、仍存活状态和代次有效性；未知或不匹配即关闭本连接，不向其发送流量。

UDS 目录保护不能替代 peer 身份验证：0700 能限制其他账号，却不能宣称抵抗所有同 UID 进程。路径替换、PID/代次变化、连接被取消都需要失败关闭。记录路径元数据也不能替代内核对端身份。

## 故障与关闭顺序

- core 死亡：host 先撤销 ready、停 accept、关闭外部 listener 和现有 TCP/UDS relay，再完成 core/guardian 回收及代次失效通知；不能保留一个看似正常的 SOCKS 端口。
- host 被强杀：由于 core/guardian 不持有入口副本，外部 listener 和 accepted fd 由内核关闭；Linux 父死亡保护或 macOS guardian 负责回收 core。端口实际可绑定仍在同一总回收预算内确认。
- guardian 死亡：仍活着的 host 关闭入口与全部 relay，再清理 core。不能只显示错误而继续接受新连接。
- 正常停止：停止接受新连接、关闭本代次已有连接、结束 core、清理监管者、验证原身份与监听释放。清理不得无限等，不能先把状态标 stopped 再遗留后台入口。
- 配置或 UDS 校验失败：入口不发布 ready，任何已排队连接关闭；没有自动 TCP 直连或绕过 core 的后备路径。

relay 必须支持有界缓冲、非阻塞读写、部分写入、背压和半关闭。阻塞的网络写不能阻止处理 core/guardian 死亡；没有实际 HTTP/HTTPS/WS/WSS 与大流量证据前，不得把小型 SOCKS 探针扩展成“业务网络已验收”。这些属于后续原生实现工作，不在本评审中编写。

## 路径与回收

使用短且私有的随机 UDS 路径，核对 Darwin/Linux sockaddr_un 长度上限。打开目录时防止符号链接替换，保留目录身份；清理只针对本任务已验证的代次目录和 socket。不要递归清理共享 `/tmp`，也不要凭一个旧路径或 PID 删除/结束另一实例。

core 异常退出可能遗留 UDS 路径。unlink 必须在确认本代次归属之后执行；如果 socket 或目录已被替换、出现意外文件，记录清理异常而非扩大删除范围。host/guardian 的重复清理应幂等，不能重复杀新代次进程。

## M0 与后续验收门槛

M0 Python transport 可行性需要：foreign 先占端口时 host 拒绝；host 先占端口时 ADDR+PORT contender 拒绝；真实 core 的 HTTP UDS 可运行；每连接 peer PID 可识别；真实 CONNECT 字节交换和客户端先半关闭通过；foreign fixture 全程保持。所有场景独立记录真实候选与平台。错误 peer 注入、core 死亡时入口自动关闭及双向半关闭/背压等完整实现要求明确进入下述 M2 验收，不能从正向 transport 结果推定已通过。

后续原生实现还需验证：fork/exec FD 泄漏、guardian armed 前后的主进程/host/core/guardian 故障、core 在客户端刚 accept/UDS connect/开始转发时退出、内核 backlog 的关闭、半关闭和背压、共享消费者/下载租约、包内签名和安装路径。Python 可行性通过只说明这条路线值得进入修订方案，不等于 M2/M4/M5 完成。

ready 协议也必须重新定义 endpoint owner：外部监听属于 **host PID**，core PID 用于内部 UDS 与生命周期核验。保留两者并明确协议版本，不能继续把“core 拥有 TCP 入口”写进 POSIX 的归属断言；Windows 原宿主路径继续单独回归。
