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

## 本地结论边界

真实 core 是 Xray 26.11.9 Linux x64，摘要由资产验证任务提供并在 runner 再核对。运行环境是 WSL2/Alpine/musl，使用私有 Zig 0.15.2/Clang 20.1.2 编译探针，没有安装系统软件。它证明这一 Linux 内核上的进程机制，不证明 Ubuntu/glibc 桌面产品兼容性。

探针使用受控 blackhole 出口，只验证真实 core 的配置读取、归属监听及 SOCKS 问候。没有验证公网节点、VLESS/REALITY 传输、Electron、安装包、签名、密钥服务或用户环境。宿主环境白名单和凭据 canary 应在后续生产宿主阶段验证，不能用当前结果宣称 R06 完成。

macOS kqueue/guardian/libproc 分支的原生 CI 结果由根任务汇总；源码存在、Linux 通过或公开头文件静态核对都不能代替原生运行。若 CI 报错，应按具体场景或编译诊断修复并重新绑定源码摘要。

Linux PDEATHSIG 只保证直接子进程；macOS guardian 是独立用户态监管。当前没有实际制造 PID 复用竞争，也不覆盖同时杀死全部监管者。生产代码要分别处理信号掩码/处理器继承、等待预算和可观测错误，不能把测试事件协议直接复制成产品协议。
