# M0 private-entry Python 探针只读评审

评审对象：`../private-entry/run.py`，SHA-256 `6a0a576fc1ecc8c0fda71dab775e23fbfc9fc1ec424641bcff7d3f108bb48a03`。本文件是静态审查，不替代该候选的原生运行报告；评审未修改作者目录或生产代码。

补充核对：作者随后更新为 `f805931930ebee879f0093db4dcf908711a5fb6c5a75d4756f86f055c67d38b5`，`LocalTarget.__init__` 增加构造失败时关闭目标 socket 的处理；已补读这一变化，能够避免 setup 异常的 FD 泄漏，不改变以下传输与证据边界判断。

## 结论

当前五个场景可以用来证明“官方 core 的 UDS + 独占 TCP Python relay”基础传输路线是否可行。未发现这些正向传输及端口竞争断言存在明显的假 PASS 路径：它们要求实际握手/数据结果或明确的端口冲突，不是仅判断进程启动。

不能把该脚本单独用作生产 C 宿主、完整背压处理、错误 peer 拒绝或 core 死亡后入口回收的完成证据。已有报告中明确排除 native guardian 等内容是正确的，仍建议补齐下面列出的具体边界。

## 已核对的有效断言

| 项目 | 代码中的实际检查 | 评审判断 |
| --- | --- | --- |
| 原始官方 core | 运行前后计算指定 binary 的 SHA-256；通过同一个可执行路径启动 | 不会只用替身服务器冒充 core；最终仍需核对期望摘要来自资产证据 |
| 真实 UDS | core 配置指向本轮随机目录下的 socket；检查目录 0700、节点类型/UID/0600；直接 UDS SOCKS 问候 | 能区分路径存在与 core 实际提供 SOCKS 服务 |
| 每连接 peer 身份 | 每次 `private_connection()` connect 后查询 SO_PEERCRED 或 LOCAL_PEERPID+getpeereid，再比较仍存活的 Popen child PID/有效 UID | 检查发生在转发客户端字节之前；不能把仅相同 UID 视为同一个实例 |
| TCP 排他选项 | SO_REUSEADDR=1、SO_REUSEPORT=0，并 getsockopt 读回后才启动 acceptor | 不只是注释声称关闭 reuseport |
| foreign 先在 | 原 fixture 开 ADDR+PORT；新 relay 必须报 EADDRINUSE；随后 fixture 发送独有标记 | 其他错误不能算冲突通过；没有通过结束原 fixture 腾出端口 |
| relay 先在 | 真实默认 Xray contender 必须非零退出，stderr 包含 address already in use；之后再次经原 relay 完整交换数据 | 不能只凭 contender 早退就算拒绝共绑 |
| 字节完整性 | 约 70 KiB 的全字节值与中文混合 payload；本地目的端反转并返回；校验完整长度和内容 | 证明实际 SOCKS CONNECT 路径，不仅是 `05 00` 问候 |
| 客户端先半关闭 | 客户端 shutdown(SHUT_WR)，目标端必须见 EOF 后才返回摘要；客户端继续接收响应及 FIN | 可证明这一特定方向的半关闭传播 |
| 任务清理 | relay 停 accept、关闭连接、等待线程；直接 core 子进程 wait/升级终止并回收；只删除新建私有目录中的已知 socket/lock，检查 FD 不增长 | 对本任务资源有真实收尾断言，不能外推任意孙进程或强杀窗口 |
| 完整结果 | 五个 scenario × iteration 精确集合与数量、每项 passed、cleanup/errors/relayErrors/FD 结果共同决定总状态 | setup 或少跑场景不能补成全通过 |

## 必须保留的边界

1. **背压未被主动制造。** 70 KiB 与分块写能检验跨块数据正确性，但未限定小 socket buffer 或安排慢读端，可能全部落在内核缓冲中。不能宣称背压、内存上限、大并发已经通过。
2. **只有正常 peer 的正向身份验证。** 未用另一进程的 UDS 替换端点制造错误 PID/UID，不能把代码有 `need()` 等同于错误 peer 拒绝场景已实测。
3. **core 死亡后 TCP 入口不会自动关闭。** 当前 `Relay.accept()` 没有 core-exit watcher；每个新连接的 UDS 连接/peer 检查会失败，但监听本身会持续到显式 `relay.close()`。因此不能把此脚本标为“core 死亡即无入口”。
4. **反向半关闭未覆盖。** 当前场景是客户端先 FIN。若服务端先关闭响应方向但继续接收长时间上传，`forward()` 的 3 秒 join 后 finally 关闭双方，不能据此承诺任意 TCP 半关闭语义。
5. **没有 native fork/guardian 证据。** Python 的 close_fds、Popen 句柄和线程清理不证明原生 C 的 FD 继承窗口、子进程 guardian、应用强杀或 kqueue/PDEATHSIG 顺序。
6. **仅由本探针发起受控本地目的地请求。** core 使用 freedom 出口以连接本机目标；不能把 `externalNetworkUsed=false` 解读为已实施一个限制所有恶意客户端只能访问回环的生产网络策略。

上述项目不要求把可行性探针重写成生产网络层，但必须在 M0 总结和后续退出条件中准确列为未证明；此前计划列出的错误 peer 拒绝、core 死亡关闭入口等如果仍是 M0 门槛，应追加对应小型验证后才能关闭。

## 后续原生实现审查入口

原生架构建议另见 `private-entry-native-review.md`。特别是：先创建受门禁控制的 core/guardian，再由宿主创建唯一 TCP listener；core/guardian 不持有入口副本；每条 UDS 连接验证对端；core 或 guardian 故障使入口与已有 relay 一起关闭；ready 的 endpoint owner 是 host 而非 core。这里只记录这些约束，没有实施生产 relay。

## HTTP UDS 与分层半关闭证据门禁

后续只读样本：HTTP 候选 `a29fa878add77a1cdc573442a0573cc966ac380439575f4f40e07e5d5bd73e67`。它已改用真实 HTTP UDS；其 `half_close_check()` 在 direct UDS 失败时立即抛出，因而这一版本的失败**不证明 via-relay 半关闭已实际执行**。作者正在补充独立路径对照，最终实现仍需另行核对候选摘要。

新分层门禁必须满足以下条件，才能区分上游 core 限制与 relay 回归：

1. **每条路径独立执行。** HTTP UDS direct、HTTP UDS via relay、HTTP TCP direct、SOCKS TCP direct 都实际启动并测试。某一路失败不能跳过其他路径；每一路先完成相同 payload 的普通往返，以排除握手、配置或目标不可达。
2. **保留功能失败。** 官方 core 的半关闭原始结果继续是 FAIL；诊断比较成功最多说明“观测与固定基线一致”，不能把 raw 功能记录改为 passed。报告分别表达 routeFeasibility、relayHalfClose、officialCoreEndToEndHalfCloseSupported。
3. **固定错误归因。** 不能把任意 RuntimeError、超时或配置失败归为已知上游限制。至少保留 CONNECT/ SOCKS 成功状态、目标实际收到的请求字节数及摘要、目标 EOF 观察、响应接收阶段、精确错误码和耗时。只有目标完整收到相同 payload、实际 core 路径均产生预期且一致的失败模式时，才能使用 known-upstream-limitation 标签。
4. **不得掩盖能力差异。** 如果旧 SOCKS TCP 支持该模式而新 HTTP 路线失败，就不能称为既有通用限制；如果 direct HTTP UDS 成功而 via relay 失败，则应判为新 relay 失败。不同平台必须分别判定，不能把 Linux 的结果自动套用 macOS。
5. **受控 UDS 正例必须是真子进程。** fixture 有实际 Popen/系统 PID，与 relay 使用相同 private_connection/peer PID/UID 校验，不伪造身份或跳过验证。该 fixture 在收到请求 EOF 后才返回完整摘要/载荷，客户端仍能读完整响应和 FIN，证明 relay 不会把双向半关闭误成双向立刻关闭。它始终标为 fixture，不冒充官方 core。
6. **每一路都清理。** core、fixture 子进程、本地目标、relay、连接线程和私有目录各自有最终收尾记录。异常路径也要清理；一个总 FD 数不增长不能替代具体子进程已回收。
7. **汇总名称与能力一致。** 若 route 可行但官方 core 端到端 FIN 失败，M0 结果必须明显带已知限制，不能对外简称“半关闭通过”。`passedCases` 不能把“失败模式比较通过”计成“官方端到端 FIN 支持”。根任务的 gate 必须读取分层字段，而非只接受一个旧版 PASS 字符串。

分层证据可以帮助 M0 决定路线，但不能自动将原开发计划中 M2 的端到端 FIN 项打勾。若固定官方 core 的既有行为确实构成限制，应在 M0 修订方案中明确能力边界、受影响的协议场景和后续处理，不把无法支持的能力藏在探针分类中。

补充诊断审查：中间候选 `377f20f670c29853ffc97890445a262566200acf28d32e0805c98118eb239cb3` 已增加目标实际收包长度和摘要，但 `exchange()` 中 `with client` 会在进入异常处理前完整关闭客户端。随后再观察的 target EOF 可能由清理关闭引发，不能拿它证明原 `SHUT_WR` 已传播。最终候选需要在清理前记录握手完成、发送完成、失败阶段、目标收包/EOF快照，并将清理后的观测分开。该意见已通知作者及根代理，尚不代表最终代码已修复。

## 分层候选的源码与本地证据复核

已复核冻结候选：run.py `16b8e3036699b0928270fee35b41c39b4382b59da036e784d66d5a0405739b21`；direct_baselines.py `d19cabdcc48d2446aada1698742d89eea7b2dea9564341e5618c85c15b0a77f4`；relay_half_close.py `e185ce41601a9f92f80a02199ac42d3170ae5ef3d6ffc03475c06022fcf96389`；controlled_uds.py `7e4763c67a6d629243fe80573286e06982272fd1ab74fc060c96471d48adc510`。

同时读取 `evidence/m0/private-entry/linux-http-layered.json`，对 20 条官方路径失败和 10 条受控 relay 正例做独立条件校验，结果见 [layered-private-entry-review.json](../../evidence/m0/process-host/layered-private-entry-review.json)。这是现有 Linux 样本复核，不代替随后四个平台原生 CI。

- 四种官方路径每轮独立运行，均先完成 70144 字节请求/70149 字节响应的普通往返，随后独立执行 FIN 模式；direct 失败已不再跳过其他路径。
- `exchange()` 已将客户端保留到 finally，失败时先采集目标快照。known 限定为 `EARLY_STREAM_EOF`、`response_length` 阶段、握手和上传完成、目标完整收包摘要匹配、目标见 EOF 且尝试回包；没有把任意异常归为上游限制。
- 官方记录的 `endToEndHalfCloseSupported` 保持 false；总状态明确带 `WITH_UPSTREAM_LIMITATION`，官方 FIN 失败不计入 25 个 route 通过项。
- 独立 UDS fixture 具有真实子进程 PID，两个连接都走同一个 Relay 的 peer PID/UID 校验；每轮实际验证客户端先 FIN 后回包，以及服务端先 FIN 后等待 3.2 秒再上传的反向场景。目标端记录实际收到的 76800 字节和固定摘要，不只相信客户端 send 完成。
- 每次 fixture 的子进程回收、两次 peer 检查、私有目录移除均有记录；样本 FD 计数为前后 4，不增长。

这一候选发现两项小修，已通知作者与根代理，修复后应由新候选 CI 形成证据：

1. direct_baselines 的 finally 先读 core.diagnostics 且未保护，诊断读取异常可能跳过 core.close。应隔离诊断读取和回收，并将 baseline relay.errors 纳入 cleanupErrors，避免隐藏内部上传截止错误。
2. 根 gate 的受控 FIN 摘要不能只检查 `receivedSha256 == requestSha256`；两者同时缺失或被一致污染也可能相等。应对本候选固定 payload 核对完整摘要 `f8b0585eb91f58c007a5634362c9f90d8543822c113f702523bc7b73408a9392`。

除上述明确小修外，未发现分层正负例被合并成官方 FIN 支持的假 PASS；不扩大本轮审查为尚未实施的 native M2 场景。根 gate 最终仍须在报告中保留官方端到端 FIN 限制，不能仅输出一句“半关闭通过”。

小修关闭记录：已复读 `direct_baselines.py` 新摘要 `6a84862f4d96f3dc827265dcaddc69c7b0194266c0284af7d415a9766e391511`，诊断读取和 core.close 已分开保护，baseline relay.errors 已计入 cleanupErrors，新增 ownedCorePid/Reaped 与 relayPeerChecks。根 gate 已把受控 payload 摘要限定为上述完整固定值。两项源码审查问题关闭；先前 Linux 运行证据仍绑定旧 direct_baselines 摘要，新的运行/CI 结果必须绑定此修复候选，不能静默改写旧报告。当前未发现新的 CI6 阻断项。
