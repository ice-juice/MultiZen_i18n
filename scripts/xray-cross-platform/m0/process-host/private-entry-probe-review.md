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
