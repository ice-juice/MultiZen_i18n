# M0 customSockopt 关闭 SO_REUSEPORT 的可行性

核对版本：Xray `676eaf66f8f05d4d558ee7a74b4736623d3feeb9` / 26.11.9，Go `go1.27.3`，Xray go.mod 固定的 `golang.org/x/sys v0.49.0`。

## 结论

**这个锁定版本不能通过常规入站 customSockopt 在默认 setReusePort 之后将 SO_REUSEPORT 关闭。** 原因是执行顺序相反：custom 设置先执行，随后被无条件的默认设置覆盖。语法合法、`-test` 通过或者单独启动成功，都不证明端口独占已被修复。

已将准确 JSON 片段提供给进程验证工作包，用于“custom0 仍可共绑”的反证，不将其称为保护配置。本文件是源码事实；实际共绑/拒绝结果由进程工作包独立记录。

## 执行顺序的源码依据

1. Go `src/net/sock_posix.go:147–168`：先 `setDefaultListenerSockopts`，再调用 Xray 提供的 Control，最后 Bind/Listen。
2. Go `src/net/sockopt_bsd.go:41–44`：BSD TCP 默认设置 SO_REUSEADDR=1。
3. Xray `transport/internet/system_listener.go:23–39`：Control 内先遍历注册 controllers；若 sockopt 非空则调用 `applyInboundSocketOptions`；最后无条件 `setReusePort(fd)`。自定义选项出错时只记日志，也不会跳过最后的 setReusePort。
4. Xray Linux `sockopt_linux.go:174–210`、Darwin `sockopt_darwin.go:248–284`：customSockopt 循环在 `applyInboundSocketOptions` 内完成。
5. Xray Linux `sockopt_linux.go:242–246`、Darwin `sockopt_darwin.go:296–300`：最后 helper 请求 SO_REUSEPORT=1。调用处忽略 helper 返回错误，因此不能仅由源码断言内核一定接受，但它显然不是一个保持自定义 0 的路径。

注册外部 listener controller 也排在自定义选项和默认 setReusePort 之前；并非可由此取得“最后写入”的常规 JSON 后置扩展点。

精确来源：

- [Xray Control 顺序](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/transport/internet/system_listener.go)
- [Linux 入站选项](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/transport/internet/sockopt_linux.go)
- [Darwin 入站选项](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/transport/internet/sockopt_darwin.go)
- [JSON 字段与构建](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/infra/conf/transport_sockopt.go)

## 精确 JSON 与平台常量

`infra/conf/transport_sockopt.go:12–18` 定义 system/network/level/opt/value/type 全为字符串；第 62 行 JSON 名为 `customSockopt`，第 125–134 行原样转换为内部配置。选项数值使用十进制字符串，运行时用 `strconv.Atoi` 解析；不能填 `"0x200"`。

| 平台 | SOL_SOCKET | SO_REUSEADDR | SO_REUSEPORT | 证据 |
| --- | --- | --- | --- | --- |
| Linux x64/arm64 | 1 | 2 | 15 | x/sys v0.49.0 的 zerrors_linux_amd64.go / zerrors_linux_arm64.go |
| Darwin x64/arm64 | 65535 | 4 | 512 | x/sys v0.49.0 的 zerrors_darwin_amd64.go / zerrors_darwin_arm64.go |

同目录的 `custom-reuseport-zero-linux.fragment.json` 与 `custom-reuseport-zero-darwin.fragment.json` 是应合并到**测试 SOCKS 入站项**的片段，不是完整配置、不是可发布保护策略。它们只请求 REUSEPORT=0，不更改 REUSEADDR，测试工作包继续独立分配端口、保管 PID 和保留外来 fixture。

若要形成运行时反证，至少比较：默认配置独立运行、自定义 0 独立运行、外来 ADDR+PORT listener 已存在时自定义 0 启动、它 ready 后外来同类 listener 加入；要求读取两个不同 socket 身份并确认清理本 core 后原 fixture 仍可用。失败/共绑结果不能被“配置语法校验成功”覆盖。

## Windows 只读边界

Xray 同 commit 的 `sockopt_windows.go:184–190` 中 `setReuseAddr` 与 `setReusePort` 都直接 return nil；没有设置 POSIX 的 SO_REUSEPORT。Go 1.27.3 的 `net/sockopt_windows.go:26–34` 中默认 TCP listener 同样 return nil，注释明确避免设置 SO_REUSEADDR，因为它可能强制绑定其他 socket 使用的端口。

这证明上述“默认主动开启 REUSEPORT”的源行为不适用于 Windows。它不是 Windows 全面端口独占/恶意进程防护的运行证明；本轮不扩展 Windows 实现范围。

- [Xray Windows 选项](https://raw.githubusercontent.com/XTLS/Xray-core/676eaf66f8f05d4d558ee7a74b4736623d3feeb9/transport/internet/sockopt_windows.go)
- [Go Windows 默认选项](https://raw.githubusercontent.com/golang/go/go1.27.3/src/net/sockopt_windows.go)

## 对 M0 决策的影响

目前不能关闭端口唯一归属问题。仅 ready 时枚举唯一 listener 仍存在之后其他同类 listener 加入的窗口，不能宣称长期独占；也不能为通过重绑定用例而直接开启探针的 REUSEPORT。

若必须保持官方二进制不变，下一步需要单独验证隔离入口方案或其他明确的 socket 所有权机制，例如由本应用宿主拥有独占 TCP 入口、core 使用私有本地传输。该方向尚未在本文件证明支持或可交付，需经新的 M0 配置与真实传输实验；不能把未验证替代思路写成已经解决。
