# M3 原生 VLESS 协议验收

入口：[test-xray-protocols.mjs](../../../../apps/desktop/scripts/test-xray-protocols.mjs)。必须传入当前平台已经 prepare、签名（适用时）、finalize 的 schema2 runtime 目录；脚本只读校验该目录，不下载 core、不改系统证书库、不修改生产 TLS 校验。

```sh
node apps/desktop/scripts/test-xray-protocols.mjs --runtime-directory <prepared-runtime>/package/xray --output <isolated-evidence>/protocols.json
```

完整计划 55 项：TLS、WS、REALITY、TLS Vision、REALITY Vision 五种传输，每种真实二进制 payload 和 HTTP/SOCKS 二跳有无认证，错误二跳密码与 UUID 拒绝；基础三种另验错误 CA/SNI、公钥/shortId。共享实例另验 3 个实例、6 个消费者、使用中拒绝停用/重启、零消费者保留、不可变节点 revision、重启 generation 变化以及单 core 崩溃隔离。

客户端全部通过当前生产 `VlessRuntimeService → XrayProcessAdapter → native host → official core` 路径。POSIX 实际使用私有 HTTP UDS 和 host 持有的 HTTP TCP；Windows 保持 Job 监管的 SOCKS5 TCP。脚本断言发布的 endpoint 协议及角色与当前已验证资产一致。废弃的 `runtime.allocate` monkeypatch 已移除；端口竞争和严格重试条件由 M2 的真实 requestedPort 负向证据及 runtime 单元测试覆盖。

TLS 的本地证书是仓库公开测试夹具。为了让官方 core 在各平台验证它，**仅测试脚本的 adapter 委托层**为受控 builder 结果加入 `certificates: [{ usage: "verify", certificate: ... }]`。生产 builder 未改，不设置 allowInsecure、不改系统 CA；坏证书场景使用另一个明确不受信任的夹具证书。REALITY 客户端不需要这项证书注入，使用生产配置原样值。

测试服务端允许直接 spawn 官方 core，但只用本次创建的 child handle，有界终止并记录 `role: test-peer-direct-core`。它不是生产 supervisor 的通过证据。夹具配置从 stdin 发送，凭据不进入 argv/env 或报告；stdout/stderr 只保留有界内存检测和字节计数，报告不写原始输出。所有目标只在回环地址，测试域名由服务端 core 的 hosts 映射解析，二跳也拒绝其他目的地。

通过条件是 `status: PASS_M3_NATIVE_PROTOCOLS`、55 个 requiredChecks 全部存在且 passed、无 cleanupErrors、全部 fixtureProcesses 停止、全部 productionProcesses 的 cleanupConfirmed 为 true，并且 manifest/core/host 与源码摘要绑定同一候选。测试报告属于原生 Node 集成；不能标记安装包、Electron 网络栈或真实浏览器的 M4/M5 验收完成。
