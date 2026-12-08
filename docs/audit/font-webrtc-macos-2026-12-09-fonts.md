# macOS 字体与 WebRTC：MAC-03 字体预设与隔离

日期：2026-12-09。状态：**MAC-03 已完成**；macOS arm64 的 `camoufox-mac-v1` 字体预设已在 macOS 和 Windows persona 上通过原生验证并开放。WebRTC 保持 MAC-02 状态，伪装仍关闭（MAC-05）。任务定义见[平台拆分](../plans/2026-12-08-font-webrtc-platform-split.md)。

## 1. 结论

- 新增独立的 `camoufox-mac-v1` 预设修订；macOS arm64 宿主可选择固定地区或按代理地区字体，macOS 和 Windows 模拟设备均可用。
- 受控后 19 个探测家族全部不可区分；宿主字体 PingFang SC、Heiti SC、Songti SC 作为原生对照在基线可见、受控后隐藏、恢复默认后重新可见。
- Canvas、DOM、`document.fonts.check`、CSS `local()`、iframe、Worker/OffscreenCanvas 与主页面结论一致；CSS `local()` 别名无法绕过。
- 初始样式表、动态 `@font-face`、FontFace API 三条 URL 字体路径均实际发起请求并改变排版，实测等待时间 ≤ 1ms（记录初次/最终宽度）。
- 基线使用 Camoufox 原生 `config.fonts` 时 FontFace API 不可用；受控预设移除该字段后三条路径均恢复。其余指纹字段与分块 `CAMOU_CONFIG` 编码由合同测试覆盖；本机原生 fixture 的 timezone 在基线和受控下均为宿主值，未作为环境保留的证据。
- 字体预设独立于 WebRTC：字体 + 禁止、字体 + 真实均隐藏宿主字体；真实模式 RTC/DataChannel 正常。
- 恢复内核默认后，应用接管的 `font.system.whitelist` 被释放，宿主字体重新可见。
- 代理地区路径：真实 SOCKS 出口解析为 US，预设为 `camoufox-mac-v1:US`，宿主字体仍隐藏。
- Windows 修订请求在 macOS 上被 `PRIVACY_FONT_PRESET_UNSUPPORTED` 拒绝；缺失字体文件的内核在启动前以 `PRIVACY_KERNEL_UNVERIFIED` 拒绝。
- 完整 Electron UI 通过 4 项检查：macOS 字体控件可用，固定地区预设保存为 `camoufox-mac-v1`，编辑恢复内核默认字体并保留 WebRTC。

## 2. 候选、环境与资源

| 项 | 值 |
| --- | --- |
| 代码候选 | `feat/macos-font-webrtc`，MAC-02 提交 `56863f1a` + 本轮未提交实现；运行时 worktree 见 receipt |
| OS | macOS 26.7（25G229），Darwin 25.6.0 |
| 架构 | arm64，Rosetta `0` |
| 运行时 | Electron 33.4.11、Node 20.18.3、Chrome 130.0.6723.191 |
| 内核 | Camoufox `152.0.4-beta.30`，`mac.arm64` 归档摘要 `3b43e766…04bc3` |
| 可执行文件 | `Camoufox.app/Contents/MacOS/camoufox`，SHA-256 `e468f25a…00b33` |
| 预设修订 | `camoufox-mac-v1` |
| 字体家族 | Arimo、Cousine、Tinos、Noto Sans SC、Noto Sans TC、Noto Sans JP、Noto Sans KR、Noto Sans Symbols 2 |
| 字体文件 | 17 个；逐文件 SHA-256/大小/家族/版权/许可证见 [capability-matrix.json](evidence/font-webrtc-macos-2026-12-09-fonts/capability-matrix.json) |

17 个文件全部带有 SIL Open Font License 1.1 元数据（名称表 13 号记录）；应用不复制或分发系统字体，只使用 Camoufox 内核已有的资源。`NotoSansSymbols2-Regular.ttf` 的名称表家族为 “Noto Sans Symbols 2”，macOS 预设使用该实测名称；历史 Windows 修订保留原拼写。

## 3. 实现改动

1. `packages/types/src/privacy.ts`：新增 `FONT_PRESET_REVISION_MACOS = "camoufox-mac-v1"`、`FONT_PRESET_REVISIONS` 与 `FontPresetRevision`；解析器接受两个已验证版本，未知版本仍拒绝；`browserPrivacyCapabilities()` 为 macOS arm64 返回字体资格与 `presetRevision`，并分别按 macOS/Windows 模拟设备判断。
2. `apps/desktop/src/main/privacy/fontResources.ts`：按修订登记字体家族与原生哨兵；macOS 使用 PingFang SC、Songti SC、Heiti SC；字体文件仍按修订键校验。
3. `apps/desktop/src/main/privacy/browserPrivacy.ts`：`PrivacyLaunchPlan` 增加 `fontRevision`/`fontSentinels`；启动时要求请求修订与宿主能力一致，验证对应字体资源，读回使用对应平台的哨兵；跨平台修订明确返回 `PRIVACY_FONT_PRESET_UNSUPPORTED`，不回退、不迁移。
4. `packages/mcp-server/src/server.ts`：字体 `presetRevision` schema 接受两个已验证版本。
5. `BrowserPrivacyFields.tsx` + 三语言：按宿主选择修订；旧平台修订显示“由另一个平台验证”的警告，重新选择地区后写入当前宿主修订。
6. UI 合同测试、模型/MCP/归档测试和原生 runner 覆盖固定地区、代理地区、两种模拟设备、恢复默认和失败路径。

## 4. 原生验证结果

同一 profile 的核心序列：

| 模式 | 宿主字体哨兵 | iframe/Worker | CSS local | URL 字体 | WebRTC |
| --- | --- | --- | --- | --- | --- |
| 基线（原生 `config.fonts`） | PingFang/Heiti/Songti 可见 | 原生 | 原生差异 | 初始/动态 CSS 请求；FontFace API 被原生 config.fonts 阻止 | 可用 |
| 字体 + 禁止 | 全部隐藏（19/19） | 与 fallback 一致 | 别名与 fallback 一致 | 初始/动态/FontFace 三条路径均 loaded、请求并改变排版 | 不可用 |
| 字体 + 真实 | 全部隐藏 | 一致 | 一致 | 三条路径均通过 | 可用；同页 DataChannel 送达 |
| 重启同一策略 | 全部隐藏 | 一致 | 一致 | 三条路径均通过 | 可用 |
| 恢复内核默认 | PingFang/Heiti/Songti 重新可见 | 原生 | 原生差异 | 原生 config.fonts 恢复，FontFace API 再次被阻止 | 可用 |

补充：

| 场景 | 结果 |
| --- | --- |
| Windows persona + macOS 预设 | 19/19 隐藏 |
| 代理地区（SOCKS，US） | `camoufox-mac-v1:US`，19/19 隐藏 |
| Windows 修订请求（macOS 宿主） | `PRIVACY_FONT_PRESET_UNSUPPORTED` |
| 缺失 `NotoSansSC-Regular.otf` 的内核 | `PRIVACY_KERNEL_UNVERIFIED`，启动前拒绝 |
| 重启测量稳定性 | 全部 Canvas/DOM 测量差异 ≤ 0.1；fontSeed 一致 |
| 偏好释放 | `prefs.js` 的 `font.system.whitelist` 精确为 8 家族；恢复后不再精确等于该名单；`multizen-privacy-preferences.json` 的 `originals` 为空 |

截图：[基线](evidence/font-webrtc-macos-2026-12-09-fonts/mac03-baseline.png)、[受控字体](evidence/font-webrtc-macos-2026-12-09-fonts/mac03-fonts.png)、[字体+真实](evidence/font-webrtc-macos-2026-12-09-fonts/mac03-fonts-real.png)、[恢复默认](evidence/font-webrtc-macos-2026-12-09-fonts/mac03-restored.png)。

## 5. 完整应用

Electron UI 通过：

- macOS 宿主字体控件可用，固定地区预设可保存；
- 经 IPC/SQLite 读回 `{ fonts: { …, presetRevision: "camoufox-mac-v1" }, webrtc: "disabled" }`；
- 编辑后恢复“内核默认”，WebRTC 禁止保持；
- 780px 无横向溢出、无 renderer page error。

截图：[宽屏](evidence/font-webrtc-macos-2026-12-09-fonts/mac03-wide.png)、[窄屏](evidence/font-webrtc-macos-2026-12-09-fonts/mac03-narrow.png)。

## 6. 验证结果

| 验证 | 结果 |
| --- | --- |
| 原生字体 runner | 8 项检查 / 7 个模式通过 |
| Electron UI | 4 项通过 |
| 隐私运行时合同 | 20 项通过 |
| 隐私 UI | 3 个文件 35 项通过 |
| 模型/归档/MCP | 10 项通过 |
| 三语言 | 3 语言 / 13 命名空间通过 |
| TypeScript | 全 workspace 通过 |

证据：[receipt.json](evidence/font-webrtc-macos-2026-12-09-fonts/receipt.json)、[capability-matrix.json](evidence/font-webrtc-macos-2026-12-09-fonts/capability-matrix.json)、[evidence-index.json](evidence/font-webrtc-macos-2026-12-09-fonts/evidence-index.json)。原始浏览器 profile、SQLite 数据库和归档未提交；提交材料已把 `/Users/<operator>` 替换为 `$HOME`，实测公网 IPv4/IPv6 替换为文档地址。

## 7. 复现命令

```bash
MAC03_PROXY=1 node scripts/font-webrtc-preflight/macos-fonts.mjs
MULTIZEN_PRIVACY_BUILD_DIR="$PWD/apps/desktop/.privacy-build" \
  yarn workspace @multizen/desktop exec electron-vite build --config electron.privacy-validation.config.ts
node scripts/font-webrtc-preflight/macos-fonts-ui.mjs
node scripts/font-webrtc-preflight/macos-mac03-receipt.mjs
```

合同/回归：

```bash
yarn typecheck
cd apps/desktop
yarn check:i18n
yarn vitest run --config vitest.privacy-runtime.config.ts
yarn vitest run --config vitest.browser-privacy-ui.config.ts
cd ../..
node scripts/font-webrtc-preflight/model-tests.mjs
```

## 8. 能力矩阵

| 宿主 | 模拟设备 | WebRTC 禁止/真实 | 伪装 | 字体预设 |
| --- | --- | --- | --- | --- |
| darwin/arm64 | macOS | 已验证（MAC-02） | 阻止 | 已验证 `camoufox-mac-v1`（MAC-03） |
| darwin/arm64 | Windows | 已验证（MAC-02） | 阻止 | 已验证 `camoufox-mac-v1`（MAC-03） |
| darwin/x64 | macOS/Windows | 未测 | 阻止 | 未测 |
| win32/x64 | Windows | 2026-12-08 已验证 | 阻止 | 2026-12-08 已验证（`camoufox-win-v1`，历史） |
| win32/x64 | macOS | 2026-12-08 已验证 | 阻止 | 不适用 |
| win32/arm64 | Windows | 未测 | 阻止 | 未测 |
| linux/x64 | Linux | 未测 | 阻止 | 未测 |

## 9. 限制与下一步

- 未在宿主系统安装/移除额外字体；这会修改用户日常字体库，按要求保留为未验项。现有 macOS 宿主字体只用作原生对照。
- 视觉覆盖为简中、繁中、日文、韩文、英文和常用符号样本；不宣称全部 Unicode、阿拉伯/印地文字或所有网站排版。
- 8 个支持地区共用同一多语言字体底座，地区用于范围和代理匹配校验，不是每国唯一字体名单。
- 原生 `config.fonts` 会阻止 FontFace API；本预设通过移除该字段解决。其他指纹字段与分块编码由合同测试覆盖；本机原生 fixture 的 timezone 在基线和受控下均为宿主值。
- macOS x64 无机器；Windows 原生回归未执行。共用字体资源、类型、MCP、UI 和验证器已变化，Windows 端必须按共用文件变化做定向回归。
- 未做安装包、签名、公证、升级/回滚和 macOS 13 最低系统验收（MAC-04）；未开放伪装（MAC-05）。
- 下一步：MAC-04 完整应用与安装产物验收。
