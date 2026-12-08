# macOS 字体与 WebRTC：MAC-02 WebRTC 禁止/真实

日期：2026-12-09。**后续状态：MAC-03 已验证并开放 macOS 字体预设；本报告保留 MAC-02 时“字体未测”的快照，见 [MAC-03 记录](font-webrtc-macos-2026-12-09-fonts.md)。** 状态：**MAC-02 已完成**；macOS arm64 的 WebRTC 禁止/真实已按原生生产驱动验证并在完整应用 UI 中完成保存/读回后开放。字体在本报告范围内保持关闭（后由 MAC-03 开放），伪装仍关闭（MAC-05）。任务定义见[平台拆分](../plans/2026-12-08-font-webrtc-platform-split.md)。

## 1. 结论

- `darwin/arm64` 的 Camoufox WebRTC 禁止、真实已开放；`darwin/x64` 仍不可选。
- 同一 profile 完成“默认 → 禁止 → 真实 → 再禁止 → 恢复默认”，每次关闭并重启浏览器；禁止时 API/候选/SDP/DataChannel 均不可用，真实时 API、UDP/TCP host、srflx、`getStats` 和同页 DataChannel 可用。
- 真实模式的 `engineIdentity` 在禁止/真实之间稳定为 `cb6e3d61…`；WebRTC 校验只读取平台内核清单，不依赖字体名单或 Windows 字体哨兵。
- 新建 macOS arm64 Camoufox 现在会得到 `{ webrtc: "disabled" }` 默认值；这是 MAC-02 开放“禁止”能力后的预期变化，MAC-01 报告中的“无默认”是开放前基线。MAC-01 时已有显式禁止会被 `PRIVACY_PLATFORM_UNSUPPORTED` 阻止；MAC-02 开放后同一请求按禁止策略启动并生效。
- 恢复默认会释放应用接管的 WebRTC 偏好；`multizen-privacy-preferences.json` 的 `originals` 为空，最终 `prefs.js` 不含 `media.peerconnection.*` 应用托管项。Camoufox 启动器自带的 broad `font.system.whitelist` 仍存在，但它不是本策略的字体控制，留待 MAC-03 处理。
- 真实 + 产品 SOCKS 代理：`https://example.com/` 已通过代理加载，但 ICE 仍出现 host UDP/TCP + srflx，同页 DataChannel 连接成功。这说明“真实”确实走宿主网络路径，会绕过代理；UI 的“可能暴露实际公网地址”提示是准确的，不能把它当作防泄漏。
- 失败路径均明确关闭：损坏策略 `PRIVACY_INVALID`、伪装 `PRIVACY_WEBRTC_MASK_UNVERIFIED`、darwin/x64 `PRIVACY_PLATFORM_UNSUPPORTED`、代理路由变化 `PRIVACY_ROUTE_CHANGED`、被修改的内核 `PRIVACY_KERNEL_UNVERIFIED`。
- 完整 Electron UI 通过 5 项检查；字体控件在 macOS 宿主上保持不可选，WebRTC 真实/禁止可保存并读回。UI 未直接启动浏览器；浏览器行为由生产驱动单独验收，UI→启动的完整链路和安装产物留给 MAC-04。

## 2. 候选、环境与内核

| 项 | 值 |
| --- | --- |
| 代码候选 | `feat/macos-font-webrtc`，MAC-01 提交 `b4083753` + 本轮未提交实现；运行时 worktree 见 receipt |
| OS | macOS 26.7（25G229） |
| 架构 | arm64，`process.arch = arm64`，Rosetta `0` |
| 运行时 | Electron 33.4.11、Node 20.18.3、Chrome 130.0.6723.191 |
| 内核 | Camoufox `152.0.4-beta.30`，`mac.arm64` 归档摘要 `3b43e766…04bc3` |
| 可执行文件 | `Camoufox.app/Contents/MacOS/camoufox`，SHA-256 `e468f25a…00b33` |
| WebRTC 内核身份 | `cb6e3d61cec5cec22895c1e2466a3b4513af26e5b318304c42faefc91d0ae857` |
| 字体 | 不参与本轮内核清单；macOS 字体能力仍为 false |

完整环境与逐文件摘要见 [capability-matrix.json](evidence/font-webrtc-macos-2026-12-09-webrtc/capability-matrix.json)。

## 3. 实现改动

1. `packages/types/src/privacy.ts`：`browserPrivacyCapabilities()` 为 `darwin/arm64` Camoufox 开放 `webrtc.disabled/real`；字体 `regionPreset` 仍只对 Windows x64 + Windows persona 开放；`defaultBrowserPrivacyPolicy()` 因而对 macOS arm64 新环境生成禁止默认值。
2. `apps/desktop/src/main/privacy/fontResources.ts`：新增按平台登记的 Camoufox 内核清单；Windows x64 保留原资源/搜索变体，macOS arm64 使用 `Camoufox.app/Contents/Resources` 布局、独立 executable/XUL/resource 摘要，并要求 macOS 不存在的 `defaults` 目录保持缺失。
3. `apps/desktop/src/main/privacy/browserPrivacy.ts`：`verifyPrivacyKernel()` 按宿主平台/架构选择清单，校验可执行文件 basename、资源来源、偏好/企业策略目录和 `omni.ja`/`policies.json` 变体；WebRTC-only 路径不读取字体文件，字体仅在字体策略请求时校验。身份键使用相对清单键，不含安装绝对路径。
4. 共用启动/偏好逻辑保留：`block_webrtc` 与最终 `media.peerconnection.enabled` 由同一 plan 生成，真实模式合并 `proxy_only* = false` 后仍以最终 prefs 为准；代理分支的临时 `enabled=false` 被隐私 prefs 覆盖。
5. 测试：新增 macOS arm64 能力/默认值/WebRTC-only 不依赖字体的合同用例，更新新建草稿默认值、UI 平台门控和模型宿主模拟。

### 共享改动边界

`verifyPrivacyKernel()` 和引擎身份算法是 Windows/macOS 共用代码；本轮只做了合同/类型测试，没有 Windows 原生机器。Windows 的 2026-12-08 结果保持历史记录，不作为本轮共享验证器通过的依据；提交后 Windows 端必须按共用文件变化做定向原生回归。

## 4. 原生模式序列

同一 profile、同一本地页面，每次 `driver.close()` 后重新 `launch()`：

| 模式 | API | 候选 | SDP | stats | 同页 DataChannel |
| --- | --- | --- | --- | --- | --- |
| 默认（`{schemaVersion:1}`） | 可用 | 7；udp/tcp host、udp srflx | 有 | 6 | 连接并收到 `multizen-preflight` |
| 禁止 | 不可用 | 0 | 无 | 0 | 不可用 |
| 真实 | 可用 | 7；udp/tcp host、udp srflx | 有 | 6 | 连接并收到 |
| 再禁止 | 不可用 | 0 | 无 | 0 | 不可用 |
| 恢复默认 | 可用 | 7；udp/tcp host、udp srflx | 有 | 6 | 连接并收到 |

禁止/真实/再禁止的引擎身份均为 `cb6e3d61…`。恢复默认后应用接管项被释放，浏览器回到原行为。另用创建时即持久化的显式禁止 profile 复测：API 不可用、候选/SDP 为空、策略保留，不再被平台能力阻止。

### Windows persona

macOS 宿主 + Windows persona + 真实 WebRTC：API 可用、候选/SDP/`getStats` 正常、同页 DataChannel 连接成功；同时固定地区字体请求被 `PRIVACY_PLATFORM_UNSUPPORTED` 拒绝，证明 WebRTC 与字体能力独立。

### 产品 SOCKS 代理路径

| 模式 | 页面 | API | 候选 | DataChannel |
| --- | --- | --- | --- | --- |
| 禁止 + 代理 | `https://example.com/` | 不可用 | 0 | 不可用 |
| 真实 + 代理 | `https://example.com/` | 可用 | udp/tcp host、udp srflx | 连接并收到 |

真实 + 代理仍走宿主网络路径，会绕过代理暴露实际地址；这是真实模式的定义和 UI 警告，不是防泄漏认证。

## 5. 失败路径与偏好恢复

| 场景 | 结果 |
| --- | --- |
| 损坏策略（`schemaVersion:99`） | `PRIVACY_INVALID`，不改写、不回退真实 |
| 伪装请求 | `PRIVACY_WEBRTC_MASK_UNVERIFIED`，请求保留 |
| darwin/x64 显式请求 | `PRIVACY_PLATFORM_UNSUPPORTED` |
| 代理路由变化 | `PRIVACY_ROUTE_CHANGED`，未启动浏览器 |
| 修改 `camoufox.cfg` 的内核克隆 | `PRIVACY_KERNEL_UNVERIFIED`，启动前拒绝 |
| 恢复默认 | 应用接管的 `media.peerconnection.*` 被移除；`originals` 为空；其他浏览器偏好未被本功能重置 |

## 6. 完整应用与界面

Electron UI 在 macOS 原生构建上通过：

- macOS 宿主显示 WebRTC 控件；字体预设选项保持禁用；
- 禁止/启用→真实可操作，伪装仍禁用；
- 创建后经 IPC/SQLite 读回 `{ schemaVersion: 1, webrtc: "real" }`，没有字体字段；
- 同一 profile 编辑自动保存切回 `{ schemaVersion: 1, webrtc: "disabled" }`；
- 780px 无横向溢出、无 renderer page error。

截图：[宽屏](evidence/font-webrtc-macos-2026-12-09-webrtc/mac02-wide.png)、[窄屏](evidence/font-webrtc-macos-2026-12-09-webrtc/mac02-narrow.png)。

## 7. 验证结果

| 验证 | 结果 |
| --- | --- |
| 原生 WebRTC runner | 6 项检查 / 9 个模式通过，含已有显式禁止、代理与失败路径 |
| Electron UI | 5 项通过 |
| 隐私运行时合同 | 18 项通过 |
| 隐私 UI | 3 个文件 34 项通过 |
| 模型/归档/MCP | 10 项通过（真实 SQLite/MCP/归档；宿主模拟单独标注） |
| TypeScript | 全 workspace 通过 |

证据：[receipt.json](evidence/font-webrtc-macos-2026-12-09-webrtc/receipt.json)、[capability-matrix.json](evidence/font-webrtc-macos-2026-12-09-webrtc/capability-matrix.json)、[evidence-index.json](evidence/font-webrtc-macos-2026-12-09-webrtc/evidence-index.json)。原始浏览器 profile、SQLite 数据库和归档未提交；提交材料已把 `/Users/<operator>` 替换为 `$HOME`。

## 8. 复现命令

```bash
MAC02_PROXY=1 node scripts/font-webrtc-preflight/macos-webrtc.mjs   # 含产品代理路径
MULTIZEN_PRIVACY_BUILD_DIR="$PWD/apps/desktop/.privacy-build" \
  yarn workspace @multizen/desktop exec electron-vite build --config electron.privacy-validation.config.ts
node scripts/font-webrtc-preflight/macos-webrtc-ui.mjs
node scripts/font-webrtc-preflight/macos-mac02-receipt.mjs
```

合同/回归：

```bash
yarn typecheck
cd apps/desktop
yarn vitest run --config vitest.privacy-runtime.config.ts
yarn vitest run --config vitest.browser-privacy-ui.config.ts
cd ../..
node scripts/font-webrtc-preflight/model-tests.mjs
```

## 9. 能力矩阵

| 宿主 | 模拟设备 | 禁止 | 真实 | 伪装 | 字体预设 |
| --- | --- | --- | --- | --- | --- |
| darwin/arm64 | macOS | 已验证（MAC-02） | 已验证（MAC-02） | 阻止 | 未测（MAC-03） |
| darwin/arm64 | Windows | 已验证（MAC-02） | 已验证（MAC-02） | 阻止 | 未测（MAC-03） |
| darwin/x64 | macOS/Windows | 未测 | 未测 | 阻止 | 未测 |
| win32/x64 | Windows | 2026-12-08 已验证 | 2026-12-08 已验证 | 阻止 | 2026-12-08 已验证（历史） |
| win32/x64 | macOS | 2026-12-08 已验证 | 2026-12-08 已验证 | 阻止 | 不适用 |
| win32/arm64 | Windows | 未测 | 未测 | 阻止 | 未测 |
| linux/x64 | Linux | 未测 | 未测 | 阻止 | 未测 |

## 10. 限制与下一步

- 仅验证 WebRTC API、候选、SDP、`getStats` 与同页 DataChannel；没有公网 STUN/TURN 接收端、WAN 抓包、跨设备音视频、IPv6 防泄漏或代理断连认证。
- 真实 + 代理已实测绕过代理暴露宿主候选；这是真实模式语义，不能作为“代理防泄漏”通过。
- 字体仍不可选，MAC-02 不触碰字体名单；Camoufox 启动器自带 broad whitelist，MAC-03 必须区分它与应用策略。
- darwin/x64 无机器；Windows 共用验证器/身份算法变更需 Windows 原生回归；本轮只有合同与类型测试。
- 未做安装包、签名、公证、升级/回滚和 macOS 13 最低系统验收（MAC-04）；未开放伪装（MAC-05）。
- 下一步：MAC-03 字体资源、隔离和模拟设备；MAC-04 完整应用/安装产物；MAC-05 公网伪装专项。
