# Camoufox 字体完善与 Windows 候选验收

任务日期：2026-12-09。产品源码候选：`777332c127f1993c48a286700d0d135b19e24f90051fadf641019a57fd3a821e`。版本：MultiZen 0.4.7，Windows x64，Electron 33.4.11，Camoufox 152.0.4-beta.30。机器可读结果及文件摘要见 [receipt.json](evidence/font-final-windows-2026-12-09/receipt.json)。

**当前结论：Windows 字体功能和本地候选包的已列范围通过；正式 Release 尚未发布。** 当前五平台发布入口实际返回 `XRAY_ACCEPTANCE_INCOMPLETE: M6`，发布范围选择及未完成原生资格见下文。

## 已实施

1. 修复恢复默认后网页字体被 Camoufox 原生 `config.fonts` 名单拦截的问题。Windows x64 启动时将库生成的系统字体名单转交 Gecko `font.system.whitelist`，从原生配置移除会同时影响 FontFace 的 `fonts` 字段。默认名单、默认字距 seed、其他身份字段和独立 WebRTC 选择保持原语义；有明确受控预设时仍使用已验证包内字族。
2. 该默认字体兼容处理只在 Windows x64 启用。没有原生配置块时保持缺省启动路径；配置块存在但格式/字体名单非法时明确拒绝，不吞掉错误。
3. CloakBrowser 字体下拉框保持禁用，字段旁新增可悬停、键盘聚焦或点击打开的 `i` 气泡，解释当前内核不能可靠限制系统字体的读取与使用，并告知已支持的 Camoufox 组合。文案覆盖简中、繁中和英文。
4. 已保存但不支持的受控字体请求仍原样保留并提示启动阻止；提供独立的“恢复内核默认字体”按钮，用户明确点击后才修改字体字段，不改 WebRTC。
5. 按用户最新指令暂停 CloakBrowser 受控字体文件隔离开发，不等待上游接口、不启动替代 Chromium 移植；后续若恢复，另行确定目标和验收范围。

## 验收结果

| 范围 | 结果 |
| --- | --- |
| 桌面源码全集 | 78 个测试文件，1,014 通过、12 个既有平台条件跳过、0 失败 |
| 隐私界面专项 | 3 个测试文件，34 通过；含禁用控件、气泡、已有请求恢复与平台资格 |
| SQLite / MCP / 归档合同 | 10 组通过 |
| 最终源码的真实 Firefox 生产驱动 | 22 项通过；受控→真实→再禁止→恢复默认，以及字体/WebRTC 独立场景 |
| 同名字体与跨上下文 | 5 组通过；普通 Chrome 正对照、CSS/local、URL 回退、iframe、Worker、system-ui 稳定性 |
| 最终打包应用 UI | 6 项通过；实际 exe、IPC/SQLite、CloakBrowser 气泡、780px 布局、保存/再生成/恢复默认 |
| 安装包解包与原生依赖 | 8 项通过；源码/ASAR/EXE 摘要、更新源、Xray schema 2 资源、全部原生模块及 SQLite 运行 |
| 类型、多语言与构建 | desktop/types/profile-manager/mcp-server 类型检查，三语言检查，生产构建通过 |
| 发布合同 | 7 项通过；实际资格入口仍拒绝未完成的 M6 |

源码测试合计 1,048 项通过；不重复累计已包含在全集中的专项测试。12 项跳过不能算原生平台验收。

### 字体恢复与实际渲染

恢复默认现在同样断言初始样式表、动态 CSS 和 FontFace API 的真实请求、DOM/Canvas 排版变化。原先只断言系统名单恢复而漏掉网页字体错误的脚本已修正。截图中简繁中文、日文、韩文、拉丁文字正常；不据此宣称全部 Unicode 覆盖。

[恢复默认后的排版截图](evidence/font-final-windows-2026-12-09/camoufox-default-fonts.png)；[CloakBrowser 不可用气泡截图](evidence/font-final-windows-2026-12-09/cloak-fonts-unavailable.png)。

### 同名字体实验的准确边界

从 OFL Cousine 生成具有不同字形度量的同名 Arimo 和独有名称 `MultiZenHostOnly`，临时注册到当前会话。普通 Chrome 实际识别到两者，且正确解析它们的完整名称 local 别名，因此注入对照有效。随后 Camoufox 的 Arimo 仍匹配已校验包内字节的网页参考字体；宿主独有字体在普通字族、local 别名、iframe 和 Worker 中均未影响排版。

实验完成后两项 `RemoveFontResourceExW` 都成功；未将字体写入系统 Fonts 目录或安装注册表。原始度量、注入正对照和清理结果见 [font-origin.json](evidence/font-final-windows-2026-12-09/font-origin.json)。

**保留内核限制**：部分包内字体通过 local-only 别名仍不可用，回退到通用字体。受控模式下的静态 CSS 和动态 FontFace 都已验证能从不可用 local 源继续回退到 URL 字体。`FontFace.status=loaded` 不作为真实加载证据，不能将这次结果宣传成完整的原生 FontFace 语义修复或所有字体来源的形式证明。

## 安装包

- 文件：`apps/desktop/release/automation-staging/288a17fe-878a-43a5-b05b-198d0e2a9f81/output-fonts-final/MultiZen-0.4.7-windows-x64-setup.exe`
- 大小：106,986,675 字节。
- SHA-256：`c79a19de70f0a1312f6512b0b86e7619722fc924a26e5600b2ba0a5b2f15a1b9`。
- 同目录保留 `latest.yml` 和外部 blockmap；安装包未做代码签名。
- [安装包检查报告](evidence/font-final-windows-2026-12-09/installer-verification.json)。

本轮实际启动了打包后的 exe，但没有在日常工作站执行 NSIS 安装、卸载或覆盖升级。解包检查和运行 UI 不替代该最终候选在一次性 Windows 测试机器上的安装/版本往返验收。

## 失败记录与修正

失败原件摘要保存在收据中，没有覆盖为 PASS：

- 同名字体探针先遇到 Node/Electron ABI 不匹配和 Firefox 隔离执行世界取值问题，分别改用匹配 Node 的依赖和页面 DOM 回传。初始 local 名称也改为字体实际 full name/PostScript name，并增加普通 Chrome 的 local 正对照。
- “所有包内 local 别名必须可用”的预期未满足。本轮保留该限制，并将来源限制与 local-to-URL 回退分别验收，没有把失败改写为完整 local 支持。
- 全集首次运行未设置已有 HTTPS 夹具所需 CA，同时暴露缺少原生配置块的启动边界。修复缺省兼容路径后，按既有网络运行器仅向测试进程提供测试 CA；随后全集通过，没有关闭 TLS 验证。
- 旧安装包检查器仍读取 Xray schema 1 的 `manifest.json` / `host-integrity.json`。现已使用已有共享 schema 2 解析器，核对源清单、上游核心摘要、host 摘要、文件集合，以及解包内容与受测 payload 的一致性；没有放宽资源验收。

## 发布与 macOS 分工

现有 [发布说明](../../scripts/app-release/README.md)和 `check-readiness.mjs` 要求 Xray M0–M6、原生运行与安装器版本资格均完成。当前 `M6.status=in_progress`，`runtimeAcceptance=false`，`installerVersionAcceptance=false`；本轮实际执行发布预检返回 `XRAY_ACCEPTANCE_INCOMPLETE: M6`。

因此尚未创建 tag 或 GitHub Release。若本次改为只发 Windows，应明确采用独立 Windows 发行范围，补齐同候选原生安装/升级验收后发布；不能把 Mac 的未完成项填成已通过。用户的发布范围选择尚待回复。

macOS 保持既有 [独立实施任务](../plans/2026-12-08-font-webrtc-platform-split.md)：两架构资源/行为、CoreText 字体来源、真实安装和最低系统验收由 Mac 端完成。Windows 模拟 Mac 仍不授予原生 Mac 支持。WebRTC 伪装继续关闭，当前测试不授予公网 STUN/TURN、IPv6 或跨设备防泄漏结论。
