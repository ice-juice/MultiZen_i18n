# M0 资产、签名与私有入口决策输入

更新：2026-12-03。本文件汇总已验证事实与仍待验证的路线，**不代表 M0 整体完成**。原生证据基线为 CI5 [Run 47002890781](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47002890781)，源码提交 `e42feaf4b9e480e3cbb2bf7c6822a7cce7c7a3197b59b0227b6004b071a116a0`，本地验收输入在 `evidence/ci-runs/47002890781/`，下载摘要核对记录为其中 `verified-downloads.json`。

## 1. 已闭合的本工作包事实

五个平台官方 Xray 26.11.9 zip/core 摘要与格式已核对，源码锁为 `676eaf66f8f05d4d558ee7a74b4736623d3feeb9`。普通 CI 改用已评审 asset-lock，避免把在线可变摘要重新当信任根；锁定模式校验两层摘要，缓存命中不访问网络。失败报告保留阶段、脱敏 URL、错误类型及 HTTP 状态。

| 原生平台（CI5 实际观测） | 生命周期探针 | macOS 签名夹具 | Electron/加密/SQLite |
| --- | --- | --- | --- |
| arm64，Darwin 25.6.0 | 380/380 | 6/6，PASS_NATIVE_FIXTURE | Electron 33.4.11、内嵌 Node 20.18.3、ABI 130；系统保护的 safeStorage 读回及 SQLite 内存库通过 |
| x86_64，Darwin 24.6.0 | 380/380 | 6/6，PASS_NATIVE_FIXTURE | 同版本及 ABI；系统保护的 safeStorage 与 SQLite 通过 |
| x86_64，Linux 6.8.0-1073-azure | 260/260 | 不适用 | 同 Electron/ABI；gnome_libsecret 与 SQLite 通过 |
| aarch64，Linux 7.0.0-1020-azure | 260/260 | 不适用 | 同 Electron/ABI；gnome_libsecret 与 SQLite 通过 |

生命周期是原 TCP core/进程监管机制探针，**不能直接复用为新 relay+HTTP UDS 原生宿主的验证**。存储实验只使用合成值、隔离 userData 和内存库，不是用户数据迁移或完整应用验收。

macOS 六项签名实测证明：内层签名改变 core 字节；签内层后计算 runtime 摘要、再封外层 app 可保持一致；之后修改 manifest 或重签 core 都会使封印失效；重算清单并重封可恢复。使用 Xcode 26.6/macOS26.5 SDK（ARM）与 Xcode16.4/macOS15.5 SDK（Intel）；编译器和 SDK 均通过同一 xcrun 选择，显式 `-isysroot`，环境白名单保持 PATH/TMPDIR。

这只是最小 app 的 ad-hoc 夹具，不证明真实 Electron 嵌套 helper/framework/entitlements 的签名、Developer ID、公证、Gatekeeper、安装或更新成功。生产采用 `mac.sign` 统一签名顺序仍需包内验收，`afterSign` 保持只读检查。

两个官方 macOS core 的 LC_BUILD_VERSION 均为 minOS **13.0.0** / SDK26.2.0。这是二进制头约束，不是已经在 macOS13 实测；CI5 实际运行系统如上。Linux core 为静态 ELF，没有 PT_INTERP/PT_DYNAMIC，但整个 Electron/浏览器应用的 glibc/最低系统要求仍须逐目标验收。构建 Node 22.23.5 与 Electron 内嵌 Node 20.18.3 是不同层次，不可混作 ABI 基线。

## 2. 必须保留的否证与更正

### 2.1 TCP core 端口共绑

固定 Xray 的 Control 在 customSockopt 后无条件尝试 SO_REUSEPORT=1；把 customSockopt 设0不能覆盖末尾设置。进程工作包已实测普通 core 和 custom0 均可与 ADDR+PORT fixture 共绑，两个不同 inode，停止 core 后原 fixture 仍服务。详见 `custom-sockopt-order-audit.md` 与对应运行证据。仅 ready 时检查“本 PID 拥有监听”不足以证明独占，也不能靠给重绑定探针加 REUSEPORT 获得绿灯。

### 2.2 SOCKS UDS 的配置门禁

CI5 四个 POSIX 平台的私有入口均 0/25，失败在 setup 的 UDS_READY_TIMEOUT。此前 `private-uds-decision-input.md` 首版只查通用地址/listener 分支，遗漏协议门禁，现已明确更正并保留失败配置。

锁定源码：

- `proxy/socks/server.go:61–62` 的 `Network()` 无条件只返回 TCP。
- `app/proxyman/inbound/always.go:111–127` 在 PortList=nil 时，仅当协议声明 Network_UNIX 才创建 dsWorker。
- `infra/conf/xray.go:158–173` 对 UDS listen 清除 PortList；显式填 port 也不能让该路径创建 SOCKS UDS worker。
- `streamSettings.network: raw/tcp` 只选择传输协议，不改 SOCKS.Server.Network()。已审计的 SOCKS 配置 schema 没有 UNIX 能力开关；不将未验证的内部 protobuf 拼装作为正式配置解法。

因此 core 可正常存活、配置构建未报错却没有 UDS worker。不能归因“UDS 都不支持”，也不能靠延长启动超时修复。

stdin 也不是当前首要根因：`main/confloader/external/external.go:32–33` 对 stdin: 确实执行 `io.ReadAll(os.Stdin)`，必须收到 EOF；现有探针 `Core.__init__` 已在 write 后 close stdin，提供了 EOF。JSON 本身不要求以换行结束。后续原生宿主仍须区分“给 core 的配置管道结束”与“应用给宿主的生命管道继续保持”。

## 3. 推荐继续验证的路线：HTTP UDS

官方 HTTP 入站 `proxy/http/server.go:54–55` 明确声明 TCP+UNIX，能通过 always.go 的 worker 门禁。候选入站为：

```json
{
  "listen": "/tmp/mz-private-generation/core.sock,0600",
  "protocol": "http",
  "settings": { "allowTransparent": false },
  "streamSettings": { "network": "tcp", "security": "none" }
}
```

仍省略 port，使用本代新建0700短目录，实际核对0600 socket及每条连接的 peer PID/UID。宿主独占 TCP listener（SO_REUSEPORT=0）只做透明转发，不实现 SOCKS/HTTP 协议，不在 UDS 后隐藏另一条可共绑的 SOCKS TCP 监听。

POSIX 的 `XrayLease.endpoint.type` 使用 `http`，Windows 保留 `socks5`。仓库已有 `ProxyProtocol = http | https | socks5`、`openTunnel` 的 HTTP CONNECT、ProfileNetworkService 的通用 endpoint，以及 AppNetwork.startRouteBridge([endpoint])，因此优先复用现有协议能力；仍须修改当前 VlessRuntimeService 固定 socks5 的端点和本地就绪检查，并回归链式代理/程序代理/浏览器。**HTTP 是既有端点类型，不等于本次 Xray 平台适配已经实现。**

本地入口不配置 TLS；这不关闭目标 HTTPS，也不改变 core 出站现有 VLESS+TLS/REALITY 配置。CONNECT 后的数据应作为字节流透传。不能把“HTTP 入站”误称“出站降为明文”；出站加密仍由原 outbounds/streamSettings 决定，需真实协议回归。

### 不访问远端的本地就绪检查

对已验证 PID/UID 的 UDS 发：

```http
GET / HTTP/1.1
Host: 127.0.0.1
Connection: close

```

实际字节使用 CRLF。由于 allowTransparent=false 且这是 origin-form，`handlePlainHTTP` 在 `server.go:204–220` 直接返回 **HTTP/1.1 400 Bad Request、Content-Length:0、Connection:close**，随后返回，未进入 outbound dispatch。它可用作本机 HTTP 协议就绪探针，不应把这个有意的400展示成故障；也不能据此宣称节点公网可用。

真正 CONNECT 在同文件173行先写200，再于191行 DispatchLink，故 **200本身不证明目标已连通**。端到端验收必须继续验证目标命中和实际数据往返，不能把远端不可达归类为本机安装损坏。

## 4. 半关闭：尚需基线对照的 core 行为

HTTP CONNECT handler 只接入 dispatcher，不直接保证 FIN 传播。锁定 `proxy/freedom/freedom.go:417–450` 的 requestDone 只执行 buf.Copy，EOF 后返回 nil，并把 timer 改为 DownlinkOnly；未调用目标 TCP conn 的 CloseWrite/SHUT_WR。`common/buf/copy.go:110–120` 将 EOF 转为 nil，也不关闭 writer。

`features/policy/policy.go:130–133` 默认 UplinkOnly/DownlinkOnly 均为 **1秒**；未配置 level 时 `app/policy/manager.go:39–43` 返回此默认。这能解释“目标等请求 FIN 才回包，约1秒后整连接结束”的源码路径；增大 DownlinkOnly 只延长等待，不会凭空产生请求 FIN。

作者报告的 Linux HTTP UDS 20/25、直接 UDS 同半关闭失败是当前线索。应保留该失败，并用同版本官方 HTTP TCP、现有 SOCKS TCP、直接 HTTP UDS 与 relay→HTTP UDS 的同场景对照区分 core 既有行为与 relay 新回归。对照完成前不写“完整半关闭透明已通过”，也不删掉原场景计作全部成功。即使确认 core 固有限制，原生 relay 自身的 client/server 两侧半关闭、背压和关闭顺序仍需独立验证并保留边界。

## 5. 进入后续阶段前仍需关闭

HTTP UDS 候选需原生证明：worker/权限/peer身份、无需outbound的本地400探针、CONNECT与二进制数据往返、两种顺序的独占端口冲突拒绝、外来服务保持、精确清理/FD无增长，以及上述半关闭基线结论。现有 Python relay 不能代替原生宿主集成；M2还须合入guardian、core死亡关闭TCP入口、错误peer负例、连接上限和背压。

保留 M0 的全部失败记录和新候选状态。此文件可用于修订方案，但不可据资产、签名和旧生命周期通过将未验收的私有入口一起标为完成。
