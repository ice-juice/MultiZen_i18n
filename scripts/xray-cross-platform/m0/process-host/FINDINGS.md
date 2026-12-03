# M0 进程监管验证发现

## 当前可据此优化的设计

1. Linux 父死亡机制必须先保留 fork 前父 PID，再在 child 设置 PDEATHSIG 后重新比对。不能在 child 延迟执行后才调用 getppid 保存“预期父进程”，因为父进程此时可能已死亡并被 reaper 接管。
2. 启动 gate 使尚未完成监管的 core 不能开始监听；故意在父死亡保护建立前留出 200ms 窗口，实际 Xray 的前后故障都必须回收。此延迟为故障注入手段，不是生产性能基线。
3. 监听消失与 TCP TIME_WAIT 不应混为一谈。一次正式复测的 260 例中出现 1 例普通 bind 失败，但进程已回收。该失败保留在 `linux-x64-port-rebind-failure.json`；事后端口状态已经消失，因此不能倒推该例的准确 TCP 状态。
4. 为验证测量方法，新增主动关闭连接的独立校准，实测 Linux TCP state 6（TIME_WAIT）、普通 bind 返回 EADDRINUSE 98、SO_REUSEADDR 的 bind+listen 成功。后续端口复用检查采用 SO_REUSEADDR，绝不使用 SO_REUSEPORT；仍要求原进程身份停止，并用占用端口负例证明不会认领或结束其他活跃监听。修正后必须完整重跑原矩阵。
5. Windows Python 的 communicate 超时异常可能没有实时 stdout，即使首行控制器身份已产生。不能依赖异常的 partial output 查找 Linux 控制器；runner 改为实时读流、缓存 controller 身份，再对身份匹配的控制器发送协作终止。
6. 强制 4.5 秒执行超时负例必须写 FAIL，不得将部分通过视为全矩阵完成。修复后已观察协作终止、原生清理完成，并独立确认 controller/app/host/core 的本次身份均不存在。保留原失败 `linux-x64-wsl-timeout-observation-failure.json` 与修复后的 `linux-x64-timeout-injection.json`、`timeout-verification.json`。
7. 测试汇总必须匹配精确的 scenario/phase/iteration 集合、重复次数、逐项布尔结果和 summary 计数；信号“已请求”不等于“已投递”，因此 faultDelivered 也参与 PASS 判定。
8. 原生 Intel macOS CI run 46989641032 在旧 C 摘要 `e0d85f…` 上得到 360/380：20 个失败均为 host-kill/ready，信号投递、监听归属和握手成功，但进程被判定停止后的第一次端口重绑定失败。现有证据尚不能区分短暂内核释放延迟与其他持有者，不能直接当作 TIME_WAIT。修正探针使“进程停止、无本任务监听持有者、端口 bind+listen 成功”在同一 5 秒故障预算内共同完成；新报告记录进程停止时间、端口可绑定时间、重试次数、首末 errno 和最终 core 身份，交由新的原生 CI 验证。
9. 身份读取失败不再直接等同进程已死：如果 PID 仍存在但身份不可观测，等待或失败，不据此通过。PID 确已不存在、身份已变为另一进程或明确处于僵尸/终止状态，才视为原身份停止。
10. CI run 46993127517 已证明宿主强杀后的端口等待修正有效，但暴露另一项测试记录错误：Mac core 在外来端口场景早退后，`not_ready` 事件重新查询身份得到 0，覆盖了启动 gate 之前已经建立的非零身份，导致收尾误判“无法确认退出”。修正后宿主事件使用保存的启动身份，suite 保留首次可信身份；晚到的 0 不覆盖它，非零身份冲突直接失败。未知 PID 仍不能被当作死亡或被清理。
11. 新增独立的 SO_REUSEPORT 负例，在真实 Linux x64 core 上 5/5 观察到同地址端口的两个不同 LISTEN socket inode。fixture 设置 CLOEXEC，child 明确关闭原 fd 后才 exec，排除了继承同一 socket 的假象；core 清理后 fixture 原 inode 保持并能响应。源码层的 setReusePort 与实际内核行为一致：仅证明“本 core 有监听”不能证明入口只有它。当前生命周期报告中普通 ADDR 外来端口负例不能外推到另一可复用监听的 Xray。
12. M0 应继续确认排他监听方案：如果固定 core 能通过受支持配置在默认设置后关闭 SO_REUSEPORT，应在实际平台验证；若只能在 ready 时枚举唯一监听，还必须处理其后其他进程加入同一端口的竞态。不能为了重绑定测试通过把 SO_REUSEPORT 加进释放判定，也不能把观察到的并存风险隐去。独立负例只证明已测试 Linux 同用户场景，不替代 macOS 或 Windows 的实际行为。
13. 使用资产工作包提供的准确 Linux customSockopt=0 片段，真实 core 的 `-test` 返回 Configuration OK，但随后的 5/5 实测仍与 ADDR+PORT fixture 共绑，且 socket inode 不同；原 fixture 在 core 清理后保持可响应。报告为 `linux-x64-reuse-port-custom-zero.json`，证明配置语法合法不等于排他性保护成立。新路线的原生 FD/guardian 评审见 `private-entry-native-review.md`。

## 本地结论边界

真实 core 是 Xray 26.11.9 Linux x64，摘要由资产验证任务提供并在 runner 再核对。运行环境是 WSL2/Alpine/musl，使用私有 Zig 0.15.2/Clang 20.1.2 编译探针，没有安装系统软件。它证明这一 Linux 内核上的进程机制，不证明 Ubuntu/glibc 桌面产品兼容性。

探针使用受控 blackhole 出口，只验证真实 core 的配置读取、归属监听及 SOCKS 问候。没有验证公网节点、VLESS/REALITY 传输、Electron、安装包、签名、密钥服务或用户环境。宿主环境白名单和凭据 canary 应在后续生产宿主阶段验证，不能用当前结果宣称 R06 完成。

macOS kqueue/guardian/libproc 分支的原生 CI 结果由根任务汇总；源码存在、Linux 通过或公开头文件静态核对都不能代替原生运行。若 CI 报错，应按具体场景或编译诊断修复并重新绑定源码摘要。

Linux PDEATHSIG 只保证直接子进程；macOS guardian 是独立用户态监管。当前没有实际制造 PID 复用竞争，也不覆盖同时杀死全部监管者。生产代码要分别处理信号掩码/处理器继承、等待预算和可观测错误，不能把测试事件协议直接复制成产品协议。
