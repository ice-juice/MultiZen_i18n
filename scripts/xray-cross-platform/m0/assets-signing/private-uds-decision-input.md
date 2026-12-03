# M0 私有 UDS + 宿主独占 TCP：决策输入

状态：已完成精确源码核对，运行可行性由 `m0/private-entry` 探针验证；本文不把合法 JSON 或源码支持等同于实际通过。Xray 仍为官方未改的 26.11.9 / commit `676eaf66f8f05d4d558ee7a74b4736623d3feeb9`。

## 精确配置与源码支持

将以下项放入测试配置的 `inbounds`；路径必须换成探针新建的短、私有目录。**省略 port**，不使用 Linux abstract `@` socket，以便两平台一致且可验证文件权限：

```json
{
  "listen": "/tmp/mz-probe-generation/core.sock,0600",
  "protocol": "socks",
  "settings": { "auth": "noauth", "udp": false },
  "streamSettings": { "network": "tcp", "security": "none" }
}
```

源码链：`infra/conf/xray.go:158–173` 将绝对路径 listen 识别为 UDS，PortList 保持 nil（即使配置 port 也清为 nil）；`transport/internet/tcp/hub.go:45–46` 的内部 port=0 构造 `net.UnixAddr`；`system_listener.go:115–116` 的 Unix 分支把 `lc.Control=nil`，因此不走 TCP 的默认 `setReusePort(1)`。路径后缀 `,0600` 在同文件 128–164 行以八进制解析，并对 socket 执行 chmod。

宿主对外持有 `127.0.0.1:<动态端口>` 的独占 listener，不启用 SO_REUSEPORT；接收连接后连接私有 UDS，验证 peer 身份，随后只转发字节。SOCKS 协议仍由 Xray 处理，环境/程序代理仍连接既有本地 SOCKS 端点。实际是否能完成真实 SOCKS CONNECT/数据传输，必须由探针证明，不能只做问候。

## 权限、身份与生命周期

| 项目 | 可核对事实与约束 |
| --- | --- |
| 私有目录 | 每代独立新建，mode 0700、当前 UID，拒绝符号链接；路径不含逗号。Darwin `sockaddr_un.sun_path` 仅 104 字节，使用短路径并核对 UTF-8 字节长度；不要使用深层仓库路径 |
| socket 权限 | 未给后缀时源码没有显式 chmod，依赖 OS/umask；采用 `,0600` 并在运行时 lstat 核验 socket 类型、owner、mode 和 inode。仅有权限并不能隔离恶意同 UID 进程 |
| 锁文件 | `filelocker_other.go:15–25` 先 `os.Create(path+'.lock')` 再阻塞式 `Flock(LOCK_EX)`；固定复用旧路径可能卡住。须使用新路径和有界启动超时 |
| 正常关闭 | Xray `UnixListenerWrapper.Close` 释放锁并移除 `.lock`，再调用 Go UnixListener.Close；Go `unixsock_posix.go:179–216` 默认对自身创建的 pathname socket 执行 unlink |
| 异常终止 | SIGKILL 不执行上述用户态清理，可能残留 socket/lock 文件；应先确认本代进程退出，再只清理自有目录和已记录 inode。未知替换物不得按名称盲删 |
| 每条连接身份 | 每次 UDS connect 后、转发任何客户端字节前核对 peer PID/UID 和本代 core 身份；不只在 ready 时做一次。查询失败、身份不符、路径替换或 core 已退出均关闭该连接 |

### 原生 peer 身份来源

- Linux x64/arm64：`SOL_SOCKET=1`、`SO_PEERCRED=17`；x/sys v0.49.0 的 `Ucred` 为 `{Pid int32, Uid uint32, Gid uint32}`，`SizeofUcred=12`。内核 `net/core/sock.c:1890–1902` 将 `struct ucred` 复制到返回缓冲区。Python 可使用本机布局 `struct.unpack("iII", getsockopt(1,17,12))`，同时校验实际长度。
- Darwin x64/arm64：`SOL_LOCAL=0`、`LOCAL_PEERPID=2`。Apple `bsd/sys/un.h:84–89` 定义常量；`bsd/kern/uipc_usrreq.c:831,851–874` 声明 `pid_t peerpid`，取连接对端 socket 的 PID 并按 `sizeof(pid_t)` 返回。探针应读取当前 SDK 常量并核对 pid_t 长度；用 `getpeereid` 获取 UID/GID，比猜测 xucred 布局更稳妥。未连接时可返回 ENOTCONN，应失败关闭，不能跳过身份验证。

## 相较修改官方 core 的取舍

保留官方二进制，可继续使用已核验的上游 archive/core 摘要，不引入自维护 core 补丁和重建发行链。原生宿主新增的是透明传输入口，不实现 VLESS/REALITY，也不改变业务的 TCP SOCKS 接口。

代价是多一段本地字节转发，宿主必须正确处理背压、半关闭、并发连接上限、异常回收和跨代失效；报告中的 TCP listener 所有者变为宿主，而 core 身份由每条 UDS 连接验证，原先“端口 PID 必须等于 core PID”的契约需要在 M0 明确修订。不能仅改显示名称后沿用旧验收。

直接修 core 的默认 REUSEPORT 或增加末尾开关，可能代码更少，但违反“官方未修改二进制”当前约束，并承担上游跟进、构建复现、许可证声明和五平台签名/完整性基线维护。它只能作为另行明确采用的备选，不能混入当前官方资产清单。

建议只有在 native 探针证明独占端口前后抢占均拒绝、UDS peer 正确/伪造路径被拒绝、真实 SOCKS CONNECT/数据往返、正常和强杀回收、外来 fixture 保留后，才把私有入口方案纳入 M0 修订结论。当前阶段仍保持待验证。

## 精确来源

- [Xray 入站地址处理](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/infra/conf/xray.go)
- [Xray TCP/UDS 分支](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/transport/internet/tcp/hub.go)
- [Xray Unix 权限与 Close](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/transport/internet/system_listener.go)
- [Xray 非 Windows 文件锁](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/transport/internet/filelocker_other.go)
- [Go 1.27.3 UnixListener 生命周期](https://raw.githubusercontent.com/golang/go/go1.27.3/src/net/unixsock_posix.go)
- [Linux peercred 返回结构](https://raw.githubusercontent.com/golang/sys/v0.49.0/unix/ztypes_linux.go)
- [Linux 内核 SO_PEERCRED](https://raw.githubusercontent.com/torvalds/linux/v6.18/net/core/sock.c)
- [Darwin 常量](https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/bsd/sys/un.h)
- [Darwin peer PID 返回](https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/bsd/kern/uipc_usrreq.c)

Linux/Darwin 数值另与 x/sys v0.49.0 的相应架构 zerrors 文件交叉核对；Apple main 头/内核只作语义来源，实际 runner 的 SDK 和 native 结果优先。文件摘要和地址保存在本工作包的来源证据中。
