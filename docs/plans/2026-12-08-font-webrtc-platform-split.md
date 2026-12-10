# 字体与 WebRTC：Windows 实施与 macOS 独立交接

日期：2026-12-08。用户明确要求按 Windows/macOS 分工：当前 Windows 设备继续调整和验证，macOS 原生实现由 Mac 端独立完成，本文提交到仓库作为交接入口。

2026-12-09 更新：用户决定继续完善 Camoufox，暂停 CloakBrowser 受控字体文件隔离开发。Windows 已修复默认模式网页字体、禁用 CloakBrowser 字体控件并加入原因气泡，候选范围与剩余发布资格见 [最终 Windows 字体候选验收](../audit/font-final-windows-2026-12-09.md)。本次没有扩展 Mac 能力；以下 Mac 原生任务继续独立执行。

2026-12-10 更新：Mac 默认字体与 Xray preflight 修复已推送，用户确认两项验证通过，按反馈关闭这两个缺口。验收来源、原始证据归档状态与发布剩余项见 [修复及复验记录](2026-12-10-macos-font-preflight-fixes.md)。M6 跨平台发行门禁仍未完成。

起点为 `main@59269611`。接手时先更新 `origin/main`，以包含本文和共用能力契约的提交为开发基线。本文是实施任务，不是 macOS 功能已通过的声明。

## 1. 分工与交付

| 工作 | Windows 当前设备 | macOS 独立设备 |
| --- | --- | --- |
| 共用配置能力、默认值和保存语义 | 本轮统一并验证 | 沿用契约，扩展已经原生验证的能力 |
| Windows x64 Camoufox 字体、WebRTC 禁止/真实 | 实施及回归，包括动态网页字体实际排版检查 | 保持 Windows 行为，修改共用文件后跑合同测试 |
| macOS arm64/x64 内核、资源路径和原生配置 | 不开放、不代验 | 分架构实施、验证和留存证据 |
| macOS 新建默认值与已有配置 | 本轮消除未验证平台自动写入不支持策略的路径；仅合同模拟 | 补真实新建、旧配置恢复和导入验收 |
| WebRTC 伪装 | 维持关闭 | 维持关闭；公网认证另立任务 |
| CloakBrowser 新显式策略 | 不在本轮开放 | 不因 Camoufox 通过而开放；需要独立内核契约 |
| 安装包/发行 | 本轮开发构建验证，边界见 Windows 记录 | Mac 先做本机产物验收，正式签名、公证与发布单独记录 |

Windows 实施结果、命令及限制见 [Windows 调整与验证](../audit/font-webrtc-windows-2026-12-08.md)。原方案及历史结果见 [实施方案](2026-12-05-font-webrtc-implementation-plan.md)和 [2026-12-05 验收记录](../audit/font-webrtc-implementation-2026-12-05.md)。历史证据原件不覆盖、不回填。

本轮增强 Windows 验收发现：动态 `FontFace` 和动态 `@font-face` 即使发起请求/加载完成，立即测量仍可能得到 fallback 宽度。测试现保留初次读数，并在样式实际挂到 DOM 后有界等待排版结果，超时仍按失败计；不能仅凭 `loaded` 或初始样式表代表动态字体通过。Mac 原生测试也须覆盖初始样式表、动态 CSS、FontFace API 三条路径，等待条件依据实际观察制定。

## 2. 已交接的共用契约

### 2.1 宿主系统与模拟设备分开

- 宿主由主进程的 `system.info()` 提供 `platform` 与 `arch`，表示实际运行的应用进程。不得从 UA、`navigator.platform` 或所选设备推断宿主系统。
- `fingerprint.device` 是对网页模拟的设备。Windows 宿主选择 Mac 设备，不等于原生 Mac 验收；Apple Silicon 上运行 x64 应用也不等于原生 arm64 验收。
- 共用函数位于 `packages/types/src/privacy.ts`：`browserPrivacyCapabilities(engine, host, device?)` 分别返回 `webrtc.disabled/real/masked` 和 `fonts.regionPreset`；省略 device 时查询该宿主的字体能力，提供 device 时同时校验模拟设备。
- `defaultBrowserPrivacyPolicy(engine, host)` 只在该组合的“禁止”能力已开放时为新环境生成默认值。当前只登记 Windows x64 Camoufox。
- 函数返回的是允许请求的配置范围。实际启动仍须通过资源身份校验与生效读回，不能把界面可选理解成安装的任意内核版本均可用。

主进程启动逻辑、ProfileManager 默认值、新建草稿和隐私配置界面共用以上契约。Mac 端扩展该函数时仍须分别开放 WebRTC 和字体，不能恢复成一个共同的 `darwin` 开关。

### 2.2 默认值与显式选择

此前 `ProfileManager.create()` 和新建界面会对所有 Camoufox 写入 `webrtc: disabled`，但启动器拒绝非 Windows x64，形成新建默认值与能力不一致的路径。本轮只修正默认值的资格判断，没有实现 Mac 原生开关。

- 未支持平台的新环境未明确选择时保留旧行为，不注入无法启动的显式策略。
- 已保存、从 Windows 导入、MCP 提交的显式策略仍完整保留，启动不支持时明确报错；不改成真实、不自动清空、不批量迁移数据库。
- `{ schemaVersion: 1 }` 是用户明确恢复旧行为的选择，新建草稿异步发现宿主或切换内核不能再次补入禁止值。
- 明确选择真实时保留实际地址暴露说明。字体修改不能隐式改变 WebRTC。
- 数据库和归档只存请求策略，运行结果 `privacyState` 继续不进入归档。

## 3. Mac 端实施顺序与退出条件

### MAC-01：固定原生基线与复现

> 2026-12-09 状态：macOS 26.7 arm64 原生基线已完成，7 项复现通过；未开放任何 macOS WebRTC/字体能力。报告见 [MAC-01 基线](../audit/font-webrtc-macos-2026-12-09.md)。

依赖：更新含本文的 `main`；具备对应架构 Mac 和实际 Camoufox 内核。

交付：`docs/audit/font-webrtc-macos-<日期>.md`、机器可读能力矩阵及原始证据索引。

1. 记录提交/工作区状态、macOS 版本与 build、物理 CPU、应用 `process.arch`、是否 Rosetta、Electron/Node 版本、内核资产摘要及实际安装路径。
2. 初始内核锁定仍是 Camoufox `v152.0.4-beta.30`。`CamoufoxBootstrap.ts` 已登记 `mac.arm64` 与 `mac.x86_64` 的归档摘要，但这只证明下载身份，不能代替字体和 WebRTC 行为验证。
3. 分别复现新建、编辑、从 Windows 导入和已有显式禁止配置。确认新建不再自动得到未支持策略；显式旧策略仍保存且被准确阻止。
4. 检查旧版本已经写入的禁止策略是否仍会阻止启动。先提供清晰的手动恢复路径，保留请求与数据；若需要迁移，单独说明规则与回滚方式，不能一律删除隐私字段。

退出条件：每种平台/架构/模拟设备/模式均有“通过、失败、未测”的独立状态；后续结果绑定准确候选。某架构没有机器时标未测，不用另一架构或 Windows 模拟设备代验。

### MAC-02：先验证并接入 WebRTC 禁止/真实

> 2026-12-09 状态：macOS arm64 WebRTC 禁止/真实已完成原生驱动、代理路径、失败路径与完整应用验证并开放；字体和伪装仍关闭。报告见 [MAC-02 记录](../audit/font-webrtc-macos-2026-12-09-webrtc.md)。

依赖：MAC-01 已明确内核及平台身份；字体适配不作为依赖。

重点文件：

- `apps/desktop/src/main/privacy/browserPrivacy.ts`
- `apps/desktop/src/main/privacy/fontResources.ts`
- `apps/desktop/src/main/privacy/managedPreferences.ts`
- `apps/desktop/src/main/FirefoxBrowserDriver.ts`
- `packages/types/src/privacy.ts`

工作：

1. 用隔离测试 profile 验证 `block_webrtc` 与最终 `media.peerconnection.enabled`，避免合并配置时互相覆盖。
2. 现有 `verifyPrivacyKernel()` 使用 Windows 的 `dirname(executable)` 布局和 `camoufox.exe/xul.dll` 清单。Mac 可执行文件在 `Camoufox.app/Contents/MacOS/camoufox`，资源布局须从实际归档和磁盘确认；不能直接把 Windows 文件名改后缀。
3. 为两种 Mac 架构分别登记可复核的资源身份、偏好/企业策略来源及已知搜索资源变体。WebRTC 单独使用必要内核清单，不依赖字体名单或 Windows 字体哨兵。
4. 实测“默认 → 禁止 → 真实 → 禁止 → 恢复默认”，每一步均关闭并重启同一 profile；分别覆盖直连与产品代理路径。
5. 禁止时 API/建连确实不可用；真实时 API、同页 DataChannel 可用；恢复默认时只恢复应用接管的偏好，保留其他用户设置。
6. 失败、错误内核、损坏策略和代理变更必须明确报错，不回退成真实模式。能力只在原生测试通过后按对应架构登记。

退出条件：生产 Firefox 驱动与完整应用均通过模式切换和失败路径。API/同页 DataChannel 通过只能算该范围的行为证据，不能写成公网防泄漏认证。

### MAC-03：字体资源、隔离和模拟设备

> 2026-12-09 状态：macOS arm64 `camoufox-mac-v1` 字体预设已完成 macOS/Windows persona、固定地区与代理地区、三种 URL 字体路径和恢复默认验证并开放；字体与 WebRTC 保持独立。报告见 [MAC-03 记录](../audit/font-webrtc-macos-2026-12-09-fonts.md)。

> 2026-12-10 补充：默认模式网页字体兼容缺口已修复，用户确认 Mac 端验证通过；原 2026-12-09 报告保留为历史记录。

依赖：MAC-01。MAC-02 可独立交付，不必等待字体。

1. 取证 Mac 内核实际字体文件、字体族、摘要、许可证与激活行为。确认是否可使用 `gfx.bundled-fonts.activate` 和 `font.system.whitelist`，通过实验决定最终方案。
2. 历史 `CAMOU_CONFIG.fonts` 曾阻止网页自定义下载字体，不能直接复用。若仍采用移除该字段的方式，须保留其余全部指纹字段及分块环境变量编码。
3. 当前 `FONT_PRESET_REVISION = camoufox-win-v1` 是既有 Windows 语义。不能全局改名或让 Mac 静默接受未经验证的 Windows 资源。若新增 Mac 预设，应扩展类型、解析、MCP schema、归档校验和 UI 的版本选择，同时保留旧 Windows 请求的正确解释。
4. 明确 Mac 宿主模拟 Mac/Windows 两类设备的支持范围。先交付证据充足的组合，其余继续不可选择；不要把当前多语言底座描述成每个国家拥有不同字体名单。
5. 替换 Windows 专用 SimSun/微软雅黑/Bahnschrift 启动探针，按实测选择 Mac 字体哨兵；确保原生对照可检测，否则不能靠“未检测到”宣布隔离成功。
6. 逐项测试 Canvas、DOM、`document.fonts.check`、CSS `local()` 重新命名、iframe、Worker/OffscreenCanvas。未知哨兵与基准 fallback 做对照。
7. 网页 URL 字体必须实际请求并改变排版，分别覆盖初始样式表、动态 `@font-face` 和 `FontFace` API；不能只用 `loaded` 或初始样式表代表动态加载。简繁中文、日文、韩文、英文与符号有截图和测量，不出现方块。字体名单与间距 seed 在重启后保持稳定。
8. 在受控测试环境安装/移除额外字体，验证隔离效果；无法执行时明确留作未验项，不修改用户日常字体库。

退出条件：字体独立于 WebRTC 开关通过；恢复内核默认后名单限制确实撤销；字体缺失、版本不符、行为不符时拒绝应用。

### MAC-04：完整应用与安装产物验收

> 2026-12-09 状态：macOS arm64 DMG/ZIP、ad-hoc 安装副本、完整 UI→IPC→SQLite→生产驱动与归档/MCP 流程已完成；11 项应用检查和 8 项产物检查通过。签名/公证、升级回滚、macOS 13 和 Xray preflight 仍待验；编辑取消语义发现为自动保存。报告见 [MAC-04 记录](../audit/font-webrtc-macos-2026-12-09-install.md)。

> 2026-12-10 补充：Xray preflight 修复已获用户确认验证通过；签名/公证、升级回滚、macOS 13 等独立项目不由此关闭。

依赖：拟开放能力对应的 MAC-02/MAC-03 通过。

- 用同一最终提交构建对应架构 Mac 应用，通过真实 UI → IPC → SQLite → 生产驱动验证。
- 覆盖新建与创建并启动、编辑、取消、重启应用、重启环境、导入导出、MCP、切换内核、重新生成指纹、代理匹配和恢复默认。
- 旧环境缺值继续沿用旧行为；明确选择不丢失；不支持策略显示可操作的原因；三语言与窄窗口可用。
- 运行共用合同及相关回归，保留 Windows 注册与资源清单。Mac 的运行通过不能代替 Windows 原生回归，若共用原生启动逻辑有改动，应交回 Windows 补验。
- 对实际 `.app`、DMG/ZIP 记录安装、首次启动、内核定位和资源完整性结果。签名类型、Developer ID、公证、升级/回滚逐项记录真实状态。
- macOS 13 仍保留既有待验目标；新系统通过不能自动关闭最低系统待验项。

退出条件：准确说明可开放的架构/模式/设备组合；安装产物和源码摘要闭合；无机器、无签名或未执行的路径明确保留。

### MAC-05：WebRTC 伪装另立验证任务

> 2026-12-09 状态：MAC-05 前置条件核查完成，**BLOCKED**——无受控公网 STUN/TURN、接收日志、WAN 抓包、第二设备或受控 IPv6 路径；未实现/未开放 `masked`，继续返回 `PRIVACY_WEBRTC_MASK_UNVERIFIED`。报告见 [MAC-05 记录](../audit/font-webrtc-macos-2026-12-09-masked.md)。

本轮不开放 `masked`。需要受控公网 STUN/TURN、远端接收日志和有权限的抓包条件，分别验证 IPv4/IPv6、mDNS、失败回退、代理断连、跨设备 DataChannel 和音视频。网页候选/SDP 显示代理 IP 或一次网站检测通过都不能代替真实源地址证据。

退出条件由公网专项定义；未完成时各平台继续返回 `PRIVACY_WEBRTC_MASK_UNVERIFIED`。

## 4. Mac 接手命令与测试入口

在新分支执行，保留其他会话的未提交工作：

```sh
git fetch origin
git switch -c feat/macos-font-webrtc origin/main
corepack yarn install --immutable
corepack yarn workspace @multizen/desktop typecheck
corepack yarn workspace @multizen/desktop check:i18n
```

配置/UI 合同可以在 Mac 上运行，它们是模拟不同宿主条件的逻辑测试，不代表原生 Windows 或 Mac 验收：

```sh
cd apps/desktop
corepack yarn exec vitest run --config vitest.browser-privacy-ui.config.ts
corepack yarn exec vitest run --config vitest.privacy-runtime.config.ts --maxWorkers 1
```

Windows 正向合同已明确注入 `platform: win32, arch: x64`，不会因 Mac 本机架构不同而假失败。Mac 实施后应增加对应的原生正向用例，同时保留未经开放组合的拒绝测试；不得通过修改生产宿主识别来让用例通过。

现有 `scripts/font-webrtc-preflight/verify-implementation.mjs` 已明确只接受 Windows x64；其中字体哨兵、路径和生产驱动 fixture 是 Windows 专项。Mac 请建立独立原生 runner/fixture，复用通用探针，不删除 Windows guard 或把其结果标成 Mac 通过。

从仓库根目录执行 `node scripts/font-webrtc-preflight/model-tests.mjs` 可验证真实 SQLite/MCP/归档，默认值断言依据实际宿主能力；Electron 和 better-sqlite3 必须安装为该原生架构及正确 ABI。Mac 端新增自己的真实创建用例并分别记录合同与原生结果，不将 Windows host 模拟当作原生结果。

## 5. 证据与提交要求

每次 Mac 原生报告至少包含：

- 提交、dirty 状态、OS/build、物理与进程架构、Rosetta 状态、运行工具版本。
- 实际内核/资源/安装产物摘要、请求策略、启动后观察与恢复结果。
- 命令、退出码、通过/失败/跳过列表、原始日志和关键截图的相对路径/摘要。
- 对照有效的字体探测、URL 字体真实排版、WebRTC API/连接结果；外网未验证时明确写出。
- 已开放能力矩阵、剩余任务及提交链接；历史失败不删除、不用后来通过覆盖。

不得归档真实 cookies、登录 profile、代理密码、完整用户数据库或媒体内容。使用专用临时数据目录；工具必须只清理自有进程和目录。提交新的 Mac 实现与报告后，Windows 端按共用文件变化执行定向回归。
