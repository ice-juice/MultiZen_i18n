# macOS 字体与 WebRTC：MAC-01 原生基线与复现

日期：2026-12-09。**后续状态：MAC-02 已开放 macOS arm64 WebRTC 禁止/真实，因此新建 darwin/arm64 Camoufox 现在会得到禁止默认值；本报告保留 MAC-01 当时的基线，见 [MAC-02 记录](font-webrtc-macos-2026-12-09-webrtc.md)。**

任务依据：[字体与 WebRTC：Windows 实施与 macOS 独立交接](../plans/2026-12-08-font-webrtc-platform-split.md)。本报告只完成 **MAC-01**，不开放任何 macOS WebRTC 或字体能力。

## 1. 结论

- macOS arm64 原生宿主上新建 Camoufox 环境不再写入未支持的显式隐私策略；macOS persona 和 Windows persona 均如此。
- 编辑配置保留“无策略”状态；真实启动使用旧行为，UI/SQLite 不出现隐式 `webrtc: disabled`。
- 旧版本或导入包中已有的显式 `{ webrtc: "disabled" }` 仍完整保留，启动被明确阻止为 `PRIVACY_PLATFORM_UNSUPPORTED`，没有被改成真实、清空或批量迁移。
- 手动恢复为 `{ schemaVersion: 1 }`（界面“沿用原配置”）后，同一 profile 可正常启动，名称、数据目录、设备与其余指纹字段保留。
- 导入 Windows 显式策略（WebRTC 禁止 + `camoufox-win-v1` 字体预设）保留并阻止启动；导入无策略的旧 Windows 配置不会补入新默认。
- MAC-02（WebRTC 行为）、MAC-03（字体）、MAC-04（完整应用/安装产物）、MAC-05（伪装公网验证）均未开始。能力矩阵中 macOS 的对应项保持“未测”。

## 2. 候选与环境

| 项 | 值 |
| --- | --- |
| 代码基线 | `origin/main@6b32067d`（含 `b99ced46` 共用能力合同） |
| 本地候选 | `feat/macos-font-webrtc`，`ed202f95` + 本任务未提交的 native runner；运行时的 dirty 状态见 receipt |
| OS | macOS 26.7（build 25G229），Darwin 25.6.0 |
| 硬件 | Mac16,7，Apple M4 Pro，arm64 |
| 进程架构 | `process.arch = arm64`；Rosetta `sysctl.proc_translated = 0` |
| 运行时 | Electron 33.4.11、Node 20.18.3、Chrome 130.0.6723.191；应用包版本 0.4.7，`app.isPackaged = false` |
| 内核 | Camoufox `152.0.4-beta.30`，安装于 `$HOME/Library/Application Support/MultiZen/camoufox` |
| 下载身份 | `mac.arm64` 归档摘要 `3b43e766…04bc3`（来自 `CamoufoxBootstrap.ts`） |
| 可执行文件 | `Camoufox.app/Contents/MacOS/camoufox`，SHA-256 `e468f25a…00b33` |

环境与内核逐文件摘要：[capability-matrix.json](evidence/font-webrtc-macos-2026-12-09/capability-matrix.json)。归档摘要只证明下载/解压身份，不代表字体或 WebRTC 行为已验证。

> 2026-12-08 的[早期探索记录](font-webrtc-implementation-2026-12-05.md#macos-arm64-补充验证2026-12-08)包含 macOS 内核哈希和字体/WebRTC 实验，但对应实现未进入当前 `main`。本轮没有复用它的能力结论；当前状态以本报告和平台拆分为准。

## 3. MAC-01 复现结果

使用真实 SQLite/ProfileManager、真实加密归档和真实生产 Firefox 驱动；浏览器数据目录均在本机临时目录，未使用日常 profile。

| 复现 | 结果 |
| --- | --- |
| macOS arm64 新建 Camoufox（macOS persona） | 无显式策略；真实启动成功，运行状态为 legacy |
| 编辑该环境（改名、locale）后再次启动 | 仍无显式策略；启动成功 |
| macOS 宿主新建 Windows persona Camoufox | 仍无显式策略；真实启动成功，未要求 Windows 字体能力 |
| 已有显式 WebRTC 禁止（模拟旧版本写入） | 策略保留；启动被 `PRIVACY_PLATFORM_UNSUPPORTED` 阻止；名称/dataDir/其余指纹未变 |
| 手动恢复为 `{ schemaVersion: 1 }` | 策略保存；同一 profile 启动成功，数据保留 |
| 导入 Windows 显式策略（禁止 + 固定地区字体预设） | 策略完整保留；启动被 `PRIVACY_PLATFORM_UNSUPPORTED` 阻止 |
| 导入 Windows 旧配置（无隐私字段） | 不注入新默认；仍为旧行为 |

启动汇总：4 次成功（新建、编辑、Windows persona、恢复后），2 次按预期阻止（已有显式禁止、Windows 显式策略导入）。

### 手动恢复路径

当前不需要数据迁移。已有显式策略在编辑界面的隐私区域显示“不受支持”警告；用户选择“沿用原配置”（`{ schemaVersion: 1 }`）或修改/恢复为旧行为后保存，下一次启动即生效。实现保留原始请求和 profile 数据，不自动删除 `fingerprint.privacy`，也不改成 `real`。

## 4. 能力矩阵

| 宿主 | 模拟设备 | WebRTC 禁止 | WebRTC 真实 | WebRTC 伪装 | 字体地区预设 | MAC-01 基线 |
| --- | --- | --- | --- | --- | --- | --- |
| darwin/arm64 | macOS | 未测 | 未测 | 阻止 | 未测 | 通过 |
| darwin/arm64 | Windows | 未测 | 未测 | 阻止 | 未测 | 通过 |
| darwin/x64 | macOS | 未测 | 未测 | 阻止 | 未测 | 未测（无该架构机器） |
| darwin/x64 | Windows | 未测 | 未测 | 阻止 | 未测 | 未测（无该架构机器） |
| win32/x64 | Windows | 2026-12-08 已验证 | 2026-12-08 已验证 | 阻止 | 2026-12-08 已验证 | 本轮未重跑 |
| win32/x64 | macOS | 2026-12-08 已验证 | 2026-12-08 已验证 | 阻止 | 不适用 | 本轮未重跑 |
| win32/arm64 | Windows | 未测 | 未测 | 阻止 | 未测 | 未测 |
| linux/x64 | Linux | 未测 | 未测 | 阻止 | 未测 | 未测 |

机器可读版本：[capability-matrix.json](evidence/font-webrtc-macos-2026-12-09/capability-matrix.json)。每一行是独立状态；macOS 的“基线通过”只覆盖本报告第 3 节的默认值/保存/阻止/恢复，不代表 WebRTC 或字体已通过。

## 5. 证据与复现

- [receipt.json](evidence/font-webrtc-macos-2026-12-09/receipt.json)：候选、环境、内核、复现、启动、源码摘要与限制。
- [capability-matrix.json](evidence/font-webrtc-macos-2026-12-09/capability-matrix.json)：逐平台/架构/模拟设备/模式状态。
- [evidence-index.json](evidence/font-webrtc-macos-2026-12-09/evidence-index.json)：保留文件与原始日志的路径、大小、SHA-256 和命令退出码。
- [mac01-report.json](evidence/font-webrtc-macos-2026-12-09/mac01-report.json)、[mac01-host.log](evidence/font-webrtc-macos-2026-12-09/mac01-host.log)：脱敏后的原始报告与运行日志。

复现命令：

```bash
node scripts/font-webrtc-preflight/macos-baseline.mjs
node scripts/font-webrtc-preflight/macos-mac01-receipt.mjs
```

原生 runner 需要真实 Camoufox 安装和可用的 macOS GUI 会话；Electron/Gecko 原生沙箱不能嵌套在 DSH 文件沙箱内。合同/回归命令：

```bash
yarn workspace @multizen/desktop run typecheck
cd apps/desktop
yarn vitest run --config vitest.privacy-runtime.config.ts
yarn vitest run --config vitest.browser-privacy-ui.config.ts
cd ../..
node scripts/font-webrtc-preflight/model-tests.mjs
```

本轮结果：typecheck 通过；隐私运行时 17 项、隐私 UI 3 个文件 33 项、模型/归档/MCP 10 项、MAC-01 原生 7 项全部通过。提交材料已把 `/Users/<operator>` 替换为 `$HOME`；原始浏览器 profile、SQLite 数据库和 `.mzar` 归档不提交，证据索引保留在本机 `.xiaojiu/font-webrtc-macos/mac01-1796747992878/`。

## 6. 未完成与边界

- MAC-01 仅固定基线与复现；没有修改生产能力函数，没有登记 darwin 的 WebRTC 或字体能力。
- darwin/x64 没有机器，保持未测；Windows 的通过结果不能替代 macOS 原生结果。
- 未做 MAC-02 的禁止/真实模式切换、内核资源清单、代理路径、失败读回；未做 MAC-03 的字体资源、隔离、模拟设备与动态网页字体；未做 MAC-04 的完整应用/安装产物；未做 MAC-05 的公网 STUN/TURN。
- 未做安装包、签名、公证、升级/回滚；macOS 13 最低系统仍为既有待验项。
- 未修改用户日常字体库、代理配置或真实用户数据。
