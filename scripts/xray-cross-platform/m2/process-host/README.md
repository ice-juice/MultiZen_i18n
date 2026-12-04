# M2 POSIX 原生宿主与验收

生产实现位于 [main.c](../../../../apps/desktop/resources/xray/host-posix/main.c)。接口以 [M2 宿主契约](../../m1/process-adapter-contract.md) 为准。Windows Job/协议实现和 TypeScript adapter 分别由对应目录的验收负责。

## 已实现行为

- Linux/macOS host 持有独占 `127.0.0.1:0` TCP，官方 core 只监听 0700 私有目录内 0600 HTTP UDS；每条连接在转发字节前校验 core PID、UID、启动身份与目录/socket 元数据。
- 读取配置前先 fork gated core、建立 Linux PDEATHSIG 或 macOS guardian，并发送 prepared。随后创建 TCP，子角色不能继承该 listener。guardian 由 fork 顺序保证不继承配置内存，FD 检查单独验证其不继承配置/生命管道。
- Linux 使用 NO_NEW_PRIVS；macOS guardian 用 kqueue 监测应用/host，host 监测 guardian。失败和停止先关闭入口及所有 relay，再有界结束本代角色。
- 单线程非阻塞 poll，最多 128 对连接，每方向 64 KiB，总 payload buffer 上限 16 MiB；按本进程 RLIMIT_NOFILE 预留 16 个控制/accept 描述符，低软限制时降低并发，不提高系统限制。支持部分读写、背压和两方向独立 FIN，无对向 FIN 后的固定短超时。
- 输入严格限制为一次 LF 结束的有效 UTF-8 配置，最多 65536 字节。check 的配置传输与执行共用 5 秒预算；清理最多另 5 秒。stderr/stdout 丢弃的 core FD 显式清除 CLOEXEC，避免同 FD dup2 后 exec 关闭 stdout。
- core exec 成败通过已有 armed 管道的 CLOEXEC 结果区分，错误可执行文件报告 CORE_EXEC_FAILED，而非配置错误。只读 inspect 不杀进程，不把不可观测身份当作停止。
- 目录及文件清理严格比对本次记录的 dev/ino/uid/mode；替换资源返回 CLEANUP_FAILED、不可重试。Linux host SIGKILL 后由仍存活的 adapter 按已保存身份和元数据受限收尾。

## 可复现原生运行

在待验平台原生构建 host。构建脚本不能用交叉编译替代运行验收：

```sh
node apps/desktop/scripts/build-xray-host.mjs --platform <linux|darwin> --arch <x64|arm64> --output <isolated-staging>/xray-host
cc -std=c11 -O2 -Wall -Wextra -Werror -pthread scripts/xray-cross-platform/m2/process-host/relay_fixture.c -o <isolated-staging>/relay-fixture

python3 scripts/xray-cross-platform/m2/process-host/acceptance.py --host <native-host> --core <official-core> --expected-core-sha256 <pinned-sha256> --iterations 20 --output <evidence>/lifecycle.json
python3 scripts/xray-cross-platform/m2/process-host/parent_fault_acceptance.py --host <native-host> --core <official-core> --expected-core-sha256 <pinned-sha256> --iterations 20 --output <evidence>/parent-faults.json
python3 scripts/xray-cross-platform/m2/process-host/protocol_acceptance.py --host <native-host> --core <official-core> --expected-core-sha256 <pinned-sha256> --output <evidence>/protocol.json
python3 scripts/xray-cross-platform/m2/process-host/topology_acceptance.py --host <native-host> --core <official-core> --expected-core-sha256 <pinned-sha256> --output <evidence>/topology.json
python3 scripts/xray-cross-platform/m2/process-host/relay_acceptance.py --host <native-host> --fixture <controlled-fixture> --output <evidence>/relay.json
```

测试只使用本次创建的进程、短临时目录和数字回环目标。域名测试通过 core 的 dns.hosts 映射 `m2-loopback.test`，不访问外部 DNS。core 文件必须是普通文件且不可 group/other 写；WSL 的默认 Windows 挂载权限不满足这一检查，应将测试文件复制到该次隔离的 Linux 临时目录并设置 0755，不能放宽生产权限校验。

脚本输出 source、binary、core/fixture、script 摘要；不同候选的报告不能合并为同一候选验收。Linux 测试进程只为自身设 subreaper，便于回收由自己的 host 强杀产生的 orphan；不修改系统设置或其他服务。

## 当前证据与边界

生产候选已通过五平台 M2 CI。最新宿主源码为 `a69d214433b038af540900dbaed8e8e2ec8baf70e14465464126bf568fa901df`，两 Mac 各 431 项、两 Linux 各 410 项原生宿主用例通过。下列本地报告保留为开发历史，最终结论使用 [M2 结果及绑定的 CI 报告](../RESULTS.md)。Darwin readiness 的关闭时序、UDS 可写低水位和测试父进程回收修正均有失败与修复后证据。

本地证据来自 Alpine 3.24.3 / musl / x86_64 / WSL2，使用私有 Zig 0.15.2 编译工具和 Python，官方 core 26.11.9。它证明机制行为，不等于 glibc Linux 安装包或 macOS 产品验收。原生 CI 报告必须另行绑定实际 OS、架构、编译器、源摘要和产物摘要。

| 脚本 | 验证内容 | 本地报告 |
| --- | --- | --- |
| acceptance.py | 官方 core check/serve、准备阶段和 ready 的 EOF/host/core SIGKILL、配置上限、缺 LF、端口冲突、额外配置、真实 CONNECT payload、晚来 REUSEPORT 竞争；Linux 14 类各 20 次 | evidence/linux-final-lifecycle-20.json |
| parent_fault_acceptance.py | 应用 SIGKILL：prepared gate、部分配置、listener 已 bind/core 未 exec、check 配置已提交/core 未 exec、ready；每类 20 次 | evidence/linux-final-parent-20.json |
| protocol_acceptance.py | 分片、恰好 64 KiB、CRLF/NUL/非法 UTF-8/空行、同块第二配置、check 执行与小 pipe 阻塞超时、SIGTERM、两种 exec 失败 | evidence/linux-protocol.json |
| topology_acceptance.py | IPv4/IPv6/域名 authority 与首帧数据；3 host 并发端口及故障隔离；100 次连接 FD 恢复基线；foreign ADDR 与 ADDR+PORT 先占保全 | evidence/linux-topology.json |
| relay_acceptance.py | 受控 fixture：2 MiB 客户先 FIN、服务先 FIN 后超过 3 秒继续 1 MiB 上传、4 MiB 背压与控制响应、128 连接上限、RLIMIT64 下 24 对连接并保留控制能力、传输时死亡/取消、错误 peer 零字节、路径替换保护、FD/凭据边界 | evidence/linux-relay.json |

受控 `relay_fixture.c` **不是官方 Xray**。它证明 native relay 自身的字节和 FIN 行为；官方 core freedom 的请求 FIN 后响应限制仍以 M0 四路径基线为准，不能据此宣称已修复。

父死亡脚本中的两个 pre-exec 窗口用本次 core 的 SIGSTOP 固定；没有测试钩子进入生产 binary。它覆盖可观测阶段，不声称恰好在 fork/guardian armed 的每条指令间强杀。prepared 之前的精细竞态、异常系统调用资源耗尽、不同 UID 对端、macOS 原生 guardian 及四 POSIX 平台候选，仍需对应故障注入/原生证据；不能由 380 次本地正常重复数量替代。

FD/argv/env/protocol 与本次私有目录均做 live 检查；“guardian 未继承配置内存”来自配置前 fork 的源码顺序及 FD 证据，未读取其他进程内存。Linux 应用与 host 同时强杀不保证主动删除已失去应用收尾者的私有文件；这不等于仍有活跃 listener。

N19 的共享消费者、双层代理、下载重定向/Range 和 N20 的安装包、签名、真实浏览器属于 M3–M5 gate。此目录的完成状态不能提前开放 POSIX 产品支持。
