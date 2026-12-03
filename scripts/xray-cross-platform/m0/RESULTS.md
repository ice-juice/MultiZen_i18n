# M0 原生可行性验证记录

状态：M0 技术可行性门禁已通过，开发方案已按验证结果修订。最终候选为 CI #7；不代表 M2 原生产品实现或 M4/M5 安装包验收。

## 最终候选与可追溯性

最终 CI #7：[`47010528271`](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47010528271)，提交 `d7989190bed5e80fcadf5c04a8e008d407f67b9b794bc0311030d884895677bd`。五份 artifact 已下载并核对页面摘要，见 [最终回执](../evidence/ci-runs/47010528271/verified-downloads.json)。四个 POSIX 平台各通过25项入口、10项 relay FIN检查，并各确认20条官方 core FIN限制对照；FD均4→4。Mac原始选项读回ADDR=4/PORT=0，Linux为1/0。两Mac各380、两Linux各260项监管全通过，Windows60项宿主基线通过；Mac六项签名/实际系统加密/SQLite及Linux密钥服务/SQLite同轮通过。

功能清理最大值：macOS arm64 329ms、x64 346ms；Linux两架构201ms。保留5秒功能预算，不把该次最大值当生产性能承诺。以下 CI #5/6 和本地失败记录用于说明设计变更，不覆盖最终候选。

- 固定官方 Xray：`26.11.9`；源 commit `676eaf66f8f05d4d558ee7a74b4736623d3feeb9`。
- 五平台资产与摘要：[asset-lock.json](asset-lock.json)。
- CI #5：[`47002890781`](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47002890781)，源 commit `e42feaf4b9e480e3cbb2bf7c6822a7cce7c7a3197b59b0227b6004b071a116a0`。
- 已通过登录后的 GitHub 页面下载五份原始产物，逐一比对页面公布的 SHA-256，并检查解压边界；[下载与判定记录](../evidence/ci-runs/47002890781/verified-downloads.json)。

## 已得到的原生结果

macOS arm64 与 x64 各完成 380 个进程监管场景，全部通过；本轮最大回收时间分别为 282ms 和 349ms。两架构各通过六项签名顺序及负向检查，实际系统加密往返和 Electron SQLite ABI 均通过。ARM 环境为 Darwin 25.6.0，Intel 环境为 Darwin 24.6.0；这不构成 macOS 13 的运行验收。

Linux x64 与 arm64 各完成 260 个监管场景，全部通过，本轮最大回收时间均为 201ms。两架构使用真实 `gnome_libsecret` 完成加密往返，在实际 Electron 33.4.11 / ABI 130 内加载 SQLite；未关闭 Chromium sandbox。Linux CI 对一个已核验的私有 Electron sandbox helper 设置权限，未改变全局 user namespace 策略。

Windows x64 CI 完成现有 Job Object 宿主的 20 次 × 3 场景。Windows 系统加密及 ABI 的证据另外保存在 [平台工作包](platform-acceptance/README.md)，不能把只含宿主的 Windows CI job 描述为完整产品验证。

功能回收预算仍为 5 秒。上述单次 CI 最大值只是观测值，不调整为 500ms 承诺。故障注入、场景集合、摘要和清理断言见各平台原始报告。

## 必须修改的设计

### 官方 TCP 监听允许端口复用

Linux 实验中，官方 core 与先占同一端口并启用 `SO_REUSEPORT` 的外来监听者 5/5 同时绑定；`customSockopt=0` 仍 5/5 同时绑定。锁定源码中 custom sockopt 之后会再次设置 `SO_REUSEPORT=1`。因此仅证明 core 拥有某个 socket inode，不足以证明公共入口独占。

来源：[复用顺序审计](assets-signing/custom-sockopt-order-audit.md)、[原生复现](../evidence/m0/process-host/linux-x64-reuse-port-custom-zero.json)。Windows 的实现不同，不把该 POSIX 结论直接套用到 Windows。

### SOCKS over UDS 路线被否证

CI #5 四个 POSIX 目标的私有入口探针全部在 `UDS_READY_TIMEOUT` 失败。进程活着且配置可被接受，不等于创建了服务监听。

锁定源码的 `proxy/socks/server.go` 仅声明 TCP；`app/proxyman/inbound/always.go` 在省略 port 的 UDS 配置下只为声明 UNIX 的协议创建 worker。前一轮通用 UDS listener 源码审计遗漏了这一协议能力门禁，原 SOCKS UDS 配置不能用于生产设计。

下一项验证为官方 HTTP 入站的 UDS：原生宿主持有独占的 IPv4 回环 TCP 入口，透明转发到私有 HTTP UDS；每个 UDS 连接校验 core PID/UID。业务路由使用已有 `ProxyEndpoint.type="http"` 与 HTTP CONNECT，Windows 保持原有 SOCKS 入口。不在原生宿主实现 SOCKS/HTTP 协议转换，也不把可被复用的内部 TCP 端口藏在 UDS 后面。

HTTP UDS 已在本地 WSL/Linux 完成新探针，但四个平台仍需原生 CI：25 项 HTTP UDS/独占入口检查、10 项 relay 双向 FIN 检查和20项官方 core 基线对照均满足各自判定，FD 无增长且任务资源已回收。[本地报告](../evidence/m0/private-entry/linux-http-layered.json) 明确标为 `PASS_PRIVATE_ENTRY_WITH_UPSTREAM_LIMITATION`，不冒充安装包或全部平台通过。

### 半关闭限制按实际层次记录

最初要求完整 core 链路透传请求 FIN 并返回后续响应的探针为20/25，失败报告 [linux-http-uds.json](../evidence/m0/private-entry/linux-http-uds.json) 保留。同版本官方 SOCKS TCP、HTTP TCP、直接 HTTP UDS 和 relay 后 HTTP UDS 四条路径，都先通过70144字节普通往返，再在“目标等请求 EOF 后回包”场景失败。失败发生在响应长度读取，观测在清理客户端之前记录，目标完整接收 payload；不是把连接失败或任意超时归为上游限制。

锁定 freedom 出站不调用目标 TCP CloseWrite，默认下行单向保活为1秒；改为2秒只推迟断开，未提供 FIN 传播。因此该特定端到端行为属于已测官方 core 限制，不能宣称支持。这里仅有 freedom 探针对照，不把它放大为完整 VLESS 链路的所有半关闭行为结论。

为确认新增 relay 没有额外丢数据，另使用独立拥有的 UDS 子进程测试双向 FIN；服务端先 FIN 后仍等待3.2秒接收上传，逐字节摘要与对端 EOF 均验证。这个分项通过不能抵消官方 core 的端到端限制。门禁还通过11个破坏负例验证，拒绝把未知错误、清理后观测、缺少场景或错误身份算成成功。

完整原生 relay 与 guardian 的集成、背压、错误 peer 拒绝、core 退出自动关闭公共入口属于 M2 必须完成的验收。HTTP/HTTPS/WS/WSS、VLESS/TLS/REALITY仍需 M3–M5 的真实业务传输验收；不能用本地 freedom 的结果替代。

## 阶段门禁

M0 已按最终 CI #7 与独立Windows系统加密/ABI证据通过。已修订需求评估和开发方案：采用独占 host TCP → 官方 HTTP UDS，保留Windows SOCKS；明确每连接peer身份、先建立监管再开放监听、签名顺序和Node22.23.5/Electron33.4.11/ABI130工具链，并记录官方FIN限制。接下来进入M1资产基础。M2–M6仍按依赖逐项推进，最低macOS13/Ubuntu桌面矩阵、实际安装包和双浏览器验收不由M0代验。

所有历史失败报告保留。M0 不以跳过新探针、放宽半关闭或所有权断言来通过。
