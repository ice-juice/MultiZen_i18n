# macOS 字体与 WebRTC：MAC-05 伪装公网认证（BLOCKED）

日期：2026-12-09。状态：**BLOCKED / 未认证**。本轮执行的是 MAC-05 前置条件核查与 masked 关闭验证，不是通过声明。`masked` 继续返回 `PRIVACY_WEBRTC_MASK_UNVERIFIED`，没有开放能力。

## 1. 结论

- 当前没有受控公网 STUN/TURN 端点、远端接收端源地址日志、有权限的 WAN 抓包、第二设备或受控 IPv6 路径；因此无法完成“伪装”所需的真实传输认证。
- 没有 masked 运行时实现可测：`resolvePrivacyLaunch()` 在浏览器启动前直接拒绝 `PRIVACY_WEBRTC_MASK_UNVERIFIED`；UI 的伪装选项保持禁用；`camoufoxPrivacyInput()` 只生成 disabled/real。
- 公开 STUN 可达只证明网络路径存在，不构成受控接收端证据；本轮没有用公网 STUN 响应或页面候选替代认证。
- 没有修改生产代码、没有打开 `masked`、没有把真实模式当作回退。

## 2. 候选与环境

| 项 | 值 |
| --- | --- |
| 候选 | `feat/macos-font-webrtc`，`054ee6d8`（MAC-04 提交） |
| OS | macOS 26.7 / Darwin 25.6.0，arm64 |
| 代理 | 本机 SOCKS5 `127.0.0.1:10808` 可用，出口国家 US |
| 直接出口 | 国家 CN（仅记录地址哈希） |
| 抓包 | `tcpdump` 存在；非 root 对 `lo0` 抓包被拒绝；`sudo -n` 需要密码 |

## 3. 前置条件核查

| 条件 | 状态 | 说明 |
| --- | --- | --- |
| 受控公网 STUN/TURN | 缺失 | 无端点、凭据、服务端控制台或接收日志 |
| 远端接收端源地址日志 | 缺失 | 无远端主机/网络可检查 |
| WAN 抓包 | 缺失 | `tcpdump` 无权限；无非交互 root |
| 第二设备/远端对端 | 缺失 | 无跨设备 DataChannel、音视频或 TURN 对端 |
| 受控 IPv6-only/双栈路径 | 缺失 | 无受控接收端；公开 STUN 的 IPv6 尝试返回 IPv4 映射，不能作为 IPv6 证据 |
| 代理断连/失败回退 | 缺失 | 需要受控代理 + 接收端组合 |
| masked 实现候选 | 缺失 | 代码中不存在可启动的 masked 路径 |

补充观察：

- 公开 STUN `stun.cloudflare.com:3478` 在直连下可达并返回 XOR-MAPPED-ADDRESS；该响应来自非受控公共服务，不能证明伪装传输。
- `.xiaojiu` 原始报告保留实测地址；提交版本已替换为文档地址/哈希，只保留不可逆出口摘要。
- 直连与代理出口国家不同（CN/US），仅用于说明网络可用；不是“伪装已生效”的证据。

## 4. masked 关闭验证

| 验证 | 结果 |
| --- | --- |
| 原生驱动 masked 请求 | MAC-02 已在启动前拒绝 `PRIVACY_WEBRTC_MASK_UNVERIFIED` |
| 隐私运行时合同 | `privacy-runtime.test.ts` 明确拒绝两个引擎的 masked 请求；本轮定向执行 1 项通过、19 项跳过 |
| 完整应用 UI | MAC-04 中“伪装 · 待公网验证”保持禁用 |
| 内核输入 | 只有 `block_webrtc` 的 disabled/real 输入；没有 IP 伪装字段 |
| 回退 | 无静默真实回退；拒绝发生在启动前 |

## 5. 认证所需条件

1. 受控公网 STUN/TURN 端点，提供服务端控制台/接收日志和凭据。
2. 有权限的 WAN 抓包或受控网络，能对照直连、HTTP/SOCKS、Xray 链的实际源地址。
3. IPv4、IPv6、mDNS、候选、SDP、`getStats` 与远端实际源地址的独立记录；页面候选不等于认证。
4. 第二设备/远端对端，覆盖跨设备 DataChannel、音视频、TURN/TCP/TLS。
5. 代理断连、路由变化、地址过期、失败回退测试；失败时明确报错，不退回真实。
6. 只有以上通过后才设计/实现 masked 候选，并在 macOS arm64/x64 与 Windows 重复。

## 6. 证据

- [receipt.json](evidence/font-webrtc-macos-2026-12-09-masked/receipt.json)
- [preflight-report.json](evidence/font-webrtc-macos-2026-12-09-masked/preflight-report.json)
- [capability-matrix.json](evidence/font-webrtc-macos-2026-12-09-masked/capability-matrix.json)
- [evidence-index.json](evidence/font-webrtc-macos-2026-12-09-masked/evidence-index.json)
- 关联：[MAC-02 WebRTC](font-webrtc-macos-2026-12-09-webrtc.md)、[MAC-04 安装验收](font-webrtc-macos-2026-12-09-install.md)

复现：

```bash
node scripts/font-webrtc-preflight/macos-masked-preflight.mjs
cd apps/desktop
yarn vitest run --config vitest.privacy-runtime.config.ts -t "rejects masked"
```

## 7. 边界

- 本报告不是 MAC-05 通过，也不是公网防泄漏、TURN 或跨设备媒体认证。
- 未使用公开 STUN/免费 TURN 作为受控证据；未把页面候选、SDP 或一次检测结果升级为认证。
- 未开放 `masked`；未修改生产代码；未提交/推送应用产物。
- 完成 MAC-05 前，各平台继续返回 `PRIVACY_WEBRTC_MASK_UNVERIFIED`。
