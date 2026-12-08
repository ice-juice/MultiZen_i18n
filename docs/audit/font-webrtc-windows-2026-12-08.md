# 字体与 WebRTC：Windows 调整和专项验证

任务开始于 2026-12-08；执行时间与准确源码身份见 [receipt.json](evidence/font-webrtc-windows-2026-12-08/receipt.json)。开发基线 `main@59269611`。本轮按用户要求完成 Windows 调整和 Mac 交接，Mac 原生实施见 [平台分工与 macOS 任务](../plans/2026-12-08-font-webrtc-platform-split.md)。

## 本轮调整

1. 新增共用 `browserPrivacyCapabilities()`，按实际应用进程的系统、架构、内核分别提供 WebRTC 禁止/真实/伪装与字体预设资格。Windows x64 Camoufox 的既有能力保留；Windows arm64/ia32、未知架构和 Mac 尚未验证组合不会仅凭系统名被界面误开放。
2. `system.info()` 增加 `arch`。新建草稿、隐私配置界面、ProfileManager 默认值和生产启动校验共用能力函数，消除四处判断不一致。
3. 只对支持的组合生成新建“禁止 WebRTC”默认值。未知/未验证组合不再自动写入无法启动的显式策略。已保存、导入、MCP 明确提交的策略仍保留；不支持时准确报错，不清空、不改成真实。
4. 修复新建草稿的明确恢复行为：用户选择 `{schemaVersion:1}` 后，切换内核或稍后完成宿主识别不会再补入禁止值；较新的明确选择不被异步结果覆盖。
5. Windows 宿主模拟 Mac 设备时，WebRTC 可以独立使用，Windows 字体预设仍不开放。运行 Windows 上的 Mac 模拟设备不是 Mac 原生验收。
6. Windows 原生 runner 增加明确平台 guard、`--local-only`、独立字体/WebRTC 场景及更强的网页字体排版断言。完整 UI 测试继续验证宽/窄窗口和真实 IPC/SQLite。

未修改 Windows 字体资源清单、Camoufox 内核或用户系统字体；未登记任何 Mac 原生新能力。

## 验证结果

| 验证 | 结果与范围 |
| --- | --- |
| 隐私能力/启动/偏好恢复合同 | 17 项通过 |
| 隐私界面、新建默认值与运行状态 | 3 个文件、33 项通过 |
| 搜索/新建、自动化及环境多语言相关回归 | 3 个文件、40 项通过 |
| 真实 SQLite、MCP、加密归档与默认值 | 10 组通过；非 Windows 条件属于宿主合同模拟 |
| 真实 Windows x64 生产 Firefox 驱动 | 19 项通过，包括三种 URL 字体路径及独立字体/WebRTC 配置 |
| 完整 Electron 界面 | 5 项通过，包括重新生成保留选择、780px 无横向溢出、保存读回与恢复默认 |
| TypeScript | desktop、types、profile-manager、mcp-server 通过 |
| 多语言 | 简中、繁中、英文键/插值/复数检查通过 |
| 独立生产构建 | main、preload、renderer 构建通过 |

真实内核为 Windows x64 Camoufox `152.0.4-beta.30`，启动前核对内核/资源身份，结果见收据中的 `engineIdentities`。Electron `33.4.11`，测试执行器 Node `22.23.5`。本轮复用既有同版本 Electron 原生运行时与匹配 ABI 的依赖，未替换其他工作区的依赖或测试数据。最终应用构建和生产驱动均来自本轮主线源码。

### 字体与页面实测

- 同一隔离 profile 完成“禁止+字体 → 真实+字体 → 再禁止+字体 → 恢复默认”，再次禁止时 API 关闭，恢复默认后系统字体限制撤销。
- 字体单独启用时，直连环境的默认 WebRTC API 仍可用。
- Windows 宿主模拟 Mac 设备，只启用真实 WebRTC 时 API 与同页 DataChannel 正常，未要求 Windows 字体预设。
- 初始样式表 URL 字体（Cousine）、动态 CSS URL 字体（Cousine）、FontFace API 字体（Arimo）分别实际请求并改变相对于 serif fallback 的排版；动态路径同时比较 DOM 和 Canvas。
- 截图检查简繁中文、日文、韩文、英文与测试符号；本次样本文字正常，没有方块。这不代表全部 Unicode 或全部网页布局都已覆盖。

### 验收脚本测量时序修正

增强测试早期仅在 `FontFace.status=loaded`/`document.fonts.ready` 后立即测量，出现 Canvas/DOM 仍等于 fallback 的失败。等待两个 animation frame 也不能稳定代表动态字族已经参与实际排版。

最终脚本在字体样式挂到 DOM 后保留初次读数，并最多等待 2.5 秒，以 DOM 与 Canvas 均出现实际宽度差作为成功条件；超时仍记录失败并使 runner 非零退出。不是只等固定时间或重跑失败用例后标通过，具体等待时长和初次/最终宽度均保存于收据。

另一次测试遇到应用自有 `about:blank` 初始导航与测试的 `navigate()` 竞争。最终 fixture 直接把本地测试页设为应用起始页，等待真实 URL 和 `readyState=complete` 后测试，未修改生产浏览器的导航逻辑。此前失败报告继续保留在本机取证目录，收据记录它们的摘要；它们不是最终通过候选的验收结果。

## 可复现入口

使用仓库声明的依赖版本与匹配 Electron ABI，从仓库根目录运行模型/生产驱动测试：

```sh
node scripts/font-webrtc-preflight/model-tests.mjs
node scripts/font-webrtc-preflight/verify-implementation.mjs --local-only
```

`MULTIZEN_PRIVACY_ENGINE_DIR` 可指定已校验的 Camoufox 安装目录；未指定时使用既有 `apps/desktop/release/network-acceptance/engines/camoufox`。若复用另一隔离工作区的同版本运行依赖，可分别设置 `MULTIZEN_PRIVACY_ELECTRON_PATH` 与 `MULTIZEN_PRIVACY_RUNTIME_MODULES`；须核对版本/原生 ABI，不能把不同依赖结果当成同一候选。

合同/UI 命令：

```sh
cd apps/desktop
corepack yarn exec vitest run --config vitest.privacy-runtime.config.ts --maxWorkers 1
corepack yarn exec vitest run --config vitest.browser-privacy-ui.config.ts
corepack yarn typecheck
corepack yarn check:i18n
```

完整 Electron 测试先使用 `electron.privacy-validation.config.ts` 生成 `apps/desktop/.privacy-build`，设置 `MULTIZEN_PRIVACY_BUILD_DIR` 为该绝对目录，再从仓库根目录运行 `node scripts/font-webrtc-preflight/ui-acceptance.mjs`。它使用隔离 userData，不操作日常环境。

## 证据和边界

- 提交的摘要与截图位于 [证据目录](evidence/font-webrtc-windows-2026-12-08/receipt.json)。完整原始日志/测试 profile 留在本机 `.xiaojiu/font-webrtc-implementation/`；提交材料不含 cookies、代理密码或用户数据库。
- 当前专项为 Windows x64、指定 Camoufox 版本、开发生产构建与实际内核，不是新安装包升级或正式发行验收。
- 本轮采用 `--local-only`，未重新认证真实代理地区、ping0 或公网 STUN/TURN。旧代理结果仅作为历史记录，不累计成当前候选的网络通过。
- 同页 DataChannel 不证明跨设备音视频、TURN、IPv6 或公网防泄漏；WebRTC 伪装仍不可用。
- macOS 两种架构、其他内核版本、CloakBrowser 新显式策略和 Windows 原生 ARM64仍分别待验，不由本轮模拟合同代替。

Windows 本轮 W01（能力一致）、W02（默认值/明确恢复）、W03（原生专项）、W04（完整界面与相关回归）完成。Mac 按 MAC-01 至 MAC-04 独立实施；公网伪装按 MAC-05/后续共用公网专项推进。
