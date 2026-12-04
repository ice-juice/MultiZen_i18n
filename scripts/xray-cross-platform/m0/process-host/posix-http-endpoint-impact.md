# M0：POSIX HTTP endpoint 接入影响

范围：只读源码评估，尚未实施。候选路线是 Windows 继续 SOCKS TCP，POSIX 使用 host 独占 TCP → 官方 core HTTP UDS。HTTP UDS 的真实可行性仍需修复后的 M0 原生报告；本文件只回答现有业务调用链能否承接明确的 HTTP endpoint。

## 结论

可以复用现有普通 HTTP CONNECT 路径，不必让原生 host 实现 SOCKS/HTTP 协议翻译，也不需要把数据库内的 VLESS 节点改成 HTTP 节点。host 仅转发字节；运行时按平台返回 `ProxyEndpoint.type`，上层按该值握手。

仓库当前没有名为 `ChainForward` 的源码实现。相关职责实际位于 `socks5Bridge.ts` 的本地客户端桥接和 `network/openTunnel.ts` 的有序多跳握手。

## 精确修改点与复用点

| 文件与位置 | 当前行为 | 后续所需调整 |
| --- | --- | --- |
| `apps/desktop/src/main/xray/VlessRuntimeService.ts:11` Runtime | 仅保存 port/pid，未保存入口协议及两个 PID 的区别 | Runtime/适配器保存本代次明确 endpoint，区分 host 入口所有者与 core 身份；不能从可变全局平台参数猜旧代次 |
| 同文件 `inspect():85` | 硬编码 `{type:'socks5',host:'127.0.0.1',port}` | 返回该代次的真实 endpoint；POSIX `http`，Windows `socks5` |
| 同文件 `acquire():92` / `XrayLease:21` | lease 复制 `info.endpoint`，类型已经是 ProxyEndpoint | 直接承接明确 endpoint，继续绑定 generation/AbortSignal；不引入每消费者独立 core |
| 同文件 `startOwned():256,325` | `xrayConfig(node, port)` 用于配置检查和真实运行 | 增显式平台入口描述：Windows 数值端口/SOCKS，POSIX 私有 UDS/HTTP；校验模式与运行模式使用同构配置 |
| 同文件 `startOwned():327` / `socksReady():376` | 统一做 SOCKS 问候 | 平台适配的本地就绪检查，保留“入口就绪”与“远端可达”区别，见下一节 |
| `apps/desktop/src/main/xray/config.ts:2–7` | 入站固定 SOCKS/TCP、回环 port、udp=false | 将入站参数与原有 VLESS 出站分离；只替换 POSIX 入站，保留 VLESS/TLS/REALITY/ws 出站内容 |
| `packages/types/src/network.ts:2–8` | ProxyProtocol/ProxyEndpoint 已支持 http/https/socks5 | 不需要新增代理协议枚举或数据库迁移 |
| `packages/types/src/vless.ts:47–60` | XrayState 只有 port/pid 等运行信息 | 若 UI/诊断需显示协议与所有者，增可选运行时字段并同步 preload/renderer；保存的 VlessInput/XrayInstance 不改协议 |
| `apps/desktop/src/main/AppNetwork.ts:142,196–226` | xray 分支取得 inspect.endpoint，交给 startRouteBridge，并按 generation 创建 Electron Session | 主路由架构可复用；增加 POSIX HTTP endpoint 的实际请求/更新/下载回归，保持代次和失败关闭 |
| 同文件 `appProxyConfig():170–182` | `${endpoint.type}://...` 生成规则 | 已按协议字段生成，无 SOCKS 假设；不要绕开 xray 专用 bridge/session 分支丢失租约隔离 |
| `apps/desktop/src/main/ProfileNetworkService.ts:46,94–95` | route.hops 保存 inspect.endpoint，交给 startRouteBridge | 可以原样承接 HTTP，补 xray 直用与 xray 前置链式路由测试；summary 仍标业务类型 vless |
| `apps/desktop/src/main/network/openTunnel.ts:61–77,99–114` | socks5 分支走 SocksClient，其余 http/https 走 HTTP CONNECT；两跳在同一 socket 顺序握手 | 现有 CONNECT 可复用；确保新 endpoint 没被误标 socks5，保留 header/首段数据与错误语义 |
| `apps/desktop/src/main/socks5Bridge.ts:37,74,97–131` | 对浏览器暴露 SOCKS5；上游通过 openTunnel(route) | `socks5://` 是浏览器侧桥，不代表上游只能 SOCKS；无需把该 URL 一并改成 HTTP |
| `apps/desktop/src/main/network/RouteHttpsAgent.ts:9–23` | 经 openTunnel 建立路径后做目标 TLS | 可复用 HTTP 上游；保留证书校验、取消和代理故障归属 |
| `apps/desktop/scripts/test-xray-protocols.mjs:12,71–78` | 测试 core 路径和 A 入口固定 Windows exe/SOCKS | 按候选入口类型/平台参数化，Windows 保留原覆盖；POSIX 经真实 host/HTTP UDS，不能只改断言文字 |
| 同文件 `:98,108,116` | 共享实例测试已用 lease.endpoint / inspect.endpoint | 可直接验证运行时类型传播；扩充真实 HTTP A→HTTP/SOCKS B 组合 |
| `apps/desktop/scripts/fixtures/xray-app-peers.mjs:13` | 服务端测试 core 路径为 xray.exe，环境为 Windows 白名单 | 平台化测试二进制/环境；VLESS 服务端角色不因客户端 HTTP 入站而改成 HTTP 服务端 |
| `apps/desktop/scripts/test-xray-host.mjs` | Windows Job Object/SOCKS 基线 | 保留 Windows 基线；POSIX 新拓扑单独测 host TCP 所有权和 UDS 对端，不能共用旧归属断言 |

以下 `socks5` 不能全局替换：`packages/types/src/vless.ts:91` 仅借用 endpoint 规范化校验远端节点 host/port；`network/openTunnel.ts:21` 仅规范化最终目标 host/port。它们不表示本地 Xray 入口必须是 SOCKS。

## 本地 ready 的语义风险

原 SOCKS greeting 不需要远端节点可达。HTTP CONNECT 若连接实际外部目标，会触发 VLESS 出站，不能直接作为同等替代，否则节点暂时断网时连本地实例也无法启用。

建议先以可信官方配置校验、独占 TCP listener 所有权、UDS 对端 PID/UID、core 仍存活和监管 armed 作为本地准备条件。若要增加 HTTP 解析烟测，需在固定 core 上验证一个不会触发外部请求的确定响应，不能靠任意 HTTP 状态猜测成功。真实 CONNECT 与远端代理质量仍通过显式线路测试执行。

## 链式路由与协议边界

POSIX Xray 作为 A 时：本地业务发送 HTTP CONNECT 请求 B 地址，core 经 VLESS 到达 B，然后 `openTunnel` 在同一 socket 上继续 B 的 HTTP CONNECT 或 SOCKS5 握手。上游本地 HTTP 不带用户名/密码，不改变 VLESS UUID 的 stdin/加密存储规则，也不改变 B 的认证处理。

普通浏览器和应用请求当前先进入本应用的 SOCKS bridge，再由桥选择上游握手。所以本期必要能力是可靠的 HTTP CONNECT 字节隧道；不能仅因为 core 是 HTTP inbound，就承诺尚未验收的直接绝对 URI 转发、认证或其他 HTTP 代理扩展。HTTP/HTTPS/WS/WSS 最终都须走真实业务链验证。

本机 HTTP 指的是回环代理入口，不等同 VLESS 远端 TLS 被降级；目标 HTTPS 的 TLS 验证和 VLESS security 仍由原路径承担。UDP 继续不在范围内。

## 必须新增或调整的验证

- POSIX type=http、Windows type=socks5 的 inspect/lease 类型传播，旧代次不得被平台状态变化重新解释。
- 真实 HTTP CONNECT 成功与非 2xx/407、分片/超长头、头后同包首段数据；不能用 `05 00` 替代新协议验证。
- HTTP A→HTTP B、HTTP A→SOCKS B，含 B 认证；目标域名保持代理侧解析，无故障直连。
- 同实例多个环境、程序 session、取消、下载/更新重定向与 Range，保持 generation、消费者计数和旧连接边界。
- Windows 原 SOCKS 宿主、常规 HTTP/HTTPS 代理、普通链式代理回归。
- 原生 relay 和现有 JS bridge 的两向半关闭、背压及 core 死亡链路应分别观察；新 relay 的局部通过不能掩盖旧桥在完整路径中的限制。

当前结论来自源码结构，不表示上述 HTTP UDS 路线已运行通过；它仍受 M0 gate 约束。
