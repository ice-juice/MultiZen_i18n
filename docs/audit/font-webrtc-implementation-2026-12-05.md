# 字体与 WebRTC 实施及本机验收记录

日期：2026-12-05，2026-12-08 补充 macOS arm64。用户已确认没有可供使用的公网测试服务器，先完成本机可验证部分，公网传输认证保留为开放门槛。

## 已交付范围

本次完成配置模型、持久化、导入导出、MCP、环境配置界面、内核适配和错误处理，并用真实 Electron 与实际浏览器内核验证。

| 能力 | 当前状态 |
| --- | --- |
| Windows x64 Camoufox 152.0.4-beta.30 字体控制 | 已实现，启动前校验内核与字体资源身份 |
| macOS arm64 Camoufox 152.0.4-beta.30 字体/WebRTC | 2026-12-08 已实现并验证；macOS x64 未实测，不可选 |
| 字体：内核默认／按代理地区／固定地区预设 | 已实现；支持 US、GB、SG、CN、TW、HK、JP、KR |
| Camoufox WebRTC：沿用原配置／禁止／启用真实 | 已实现，真实模式显示可能暴露实际公网地址的说明 |
| WebRTC：启用伪装 | 保留请求结构与 UI 入口，但不可选择；导入或 MCP 请求会在启动前明确拒绝 |
| CloakBrowser 新的字体／WebRTC显式策略 | 未认证，因此不可选择；不会使用无效参数假装支持 |
| 旧环境 | 缺字段沿用旧行为，不批量迁移；重新生成或匹配代理不丢明确选择 |

本轮没有安装新版本或发布安装包。源码已完成，独立生产构建位于 `<项目根目录>/apps/desktop/.privacy-build/`，应用与浏览器测试均使用自有临时数据目录。

## 字体补验与最终选择

原方案使用 Camoufox 的 `config.fonts`：纯西文集合会产生中文方块；补入 Noto 后虽恢复显示，仍会阻止网页自行定义的下载字体家族。因此没有采用该路径。

最终实现使用 Firefox 的 `font.system.whitelist`，并在 `launchOptions()` 之后移除库自动生成的 `CAMOU_CONFIG.fonts`，保留其他指纹字段。它限制系统／本地字体匹配，同时允许网页 URL 字体。

允许的 8 个字体家族为 Arimo、Cousine、Tinos、Noto Sans SC、Noto Sans TC、Noto Sans JP、Noto Sans KR、Noto Sans Symbols2。全部使用现有内核自带资源；17 个字体文件包含 SIL OFL 1.1 元数据，应用不复制或分发本机 Windows/Office 字体。通用 sans-serif、serif、monospace 及中日韩语言组均映射到真实存在的资源。

本轮对照确认：

- 简繁中文、日文、韩文、英文及测试符号正常显示，主页面和 iframe 无方块。
- 宋体、微软雅黑、Bahnschrift 等未允许名字在 Canvas、DOM、Worker 路径不再表现为独立字体。
- CSS `@font-face src:local("SimSun")` 重新命名也不能绕过；原生对照宽度 496，受控后与 fallback 同为约 547.67。
- CSS URL 下载字体仍有实际请求并参与排版，测量约 557.08，与 fallback 不同；不是只依据 `FontFace.status` 宣布成功。
- ping0 的客户端“中文字体”显示“无”。最终方案那次服务端交叉校验仍等待，因此不宣称该次服务端已完成 `has_cn_fonts=false`。

8 个地区目前共用同一稳定的多语言字体底座，地区用于范围和代理匹配校验，不宣称每个国家具有不同字体名单。没有验证跨机器同名字体替换、所有文字系统或所有可能的字体探测方式。

详细补验材料：`<项目根目录>/.xiaojiu/font-webrtc-followup/summary.json`、`font-preset-evidence.json`、`css-local-report.json`、`report-preference-production.json`。

## WebRTC 与公网边界

用户指定的 `socks5://127.0.0.1:10808` 已用于真实代理链测试。产品驱动成功通过完整代理获取受支持地区，在真实 ping0 页面应用受控字体并保持 WebRTC 禁止。

禁止与真实模式通过实际内核验证，且同一测试 profile 完成“禁止 → 真实 → 再禁止 → 恢复默认”重启序列。禁止时 `RTCPeerConnection` 不可用；真实时 API 与同页 DataChannel 可用。

仍没有公网接收端日志、WAN 抓包或跨设备 TURN/音视频认证。因此 `masked` 在所有内核上都返回明确的 `PRIVACY_WEBRTC_MASK_UNVERIFIED`，不会退回真实模式。原先实验的“指定地址出现在候选、SDP、统计接口”只算页面身份能力证据，不升级成公网防泄漏承诺。

## 启动与持久化保护

- 请求配置与运行结果分开。运行结果包括请求／生效策略、内核身份、路由指纹、启动代次与原因码，不进入导出归档。
- 内核校验包含 exe、xul、配置 schema、默认偏好文件、omni 资源、企业策略及字体资源；只接受测量过的原始构建或应用已知的搜索修复资源组合。
- 启动后、向用户报告成功前，再读回 WebRTC API 和几个受限本机字体的测量结果。行为不符则关闭本次浏览器并报告 `PRIVACY_APPLY_FAILED`。
- 按代理地区失败、内核不匹配、路由变化、未知版本／枚举、损坏策略均不会静默回退。
- 新建明确选择 Camoufox 的环境默认禁止；旧环境缺值不被转换。显式完整 `privacy` 对象替换旧策略，整体省略则保留；`{schemaVersion:1}` 恢复旧策略。
- 应用记录自己接管的 Firefox 偏好原值，切回默认时只恢复这些键，随后释放所有权。验证覆盖了“真实后再禁止”和“字体限制后恢复默认”，防止上一次会话的 prefs 残留。
- 损坏数据可以在界面看到并明确恢复，不会自动被清空；编辑窗口只刷新运行状态，不覆盖未保存的草稿。

## macOS arm64 补充验证（2026-12-08）

> 2026-12-09 说明：以下为早期探索记录，对应实现未进入当前 `main`。macOS 当前状态以[平台拆分](../plans/2026-12-08-font-webrtc-platform-split.md)和 [MAC-01 基线](font-webrtc-macos-2026-12-09.md)为准；本文内容不回填、不删除。

用户要求补齐 macOS 平台。本轮在 macOS 26.7（Darwin 25.6.0，arm64）上，使用同一 pinned Camoufox 152.0.4-beta.30 `mac.arm64` 构建，完成字体预设与 WebRTC 的本机验收。Windows 证据仍来自 2026-12-05，没有用 macOS 结果代验 Windows；本轮 Windows 侧只做了平台清单化改动，并由单元/类型检查覆盖。

### 平台能力

- `PRIVACY_HOST_PLATFORMS` 现为 win32/x64 与 darwin/arm64 两项；macOS x64 未实测，仍不可选，界面按 `system:info` 的 platform/arch 判断。
- 内核身份按平台拆分：macOS 校验 `Camoufox.app/Contents/MacOS/camoufox`、`XUL`、`Contents/Resources/camoufox.cfg`、`properties.json`、`browser/omni.ja`、`omni.ja`、`distribution/policies.json` 以及 17 个字体文件。macOS 构建没有 Windows 的 `defaults/pref` 目录，清单要求该目录缺失，出现即判定未验证。
- 引擎身份不再随“本次是否请求字体”变化，统一包含字体资源；WebRTC-only 策略同样会校验字体资源，避免同一内核出现两个身份。

### 字体

沿用 `camoufox-win-v1` Windows persona 预设与 8 个 bundled OFL 字体家族。macOS persona 的字体预设本轮仍未开放：预设按模拟 Windows 系统设计，只验证了 macOS 宿主上运行 Windows persona。实测结果：

- 基线（无策略）可见 Arial、Times New Roman、SimSun、Microsoft YaHei、PingFang SC、Heiti SC、Songti SC、Hiragino Sans GB、Helvetica、Menlo、Monaco 等 17 个宿主/内核字体；
- 受控后 23 个探测家族全部不可区分，包含 PingFang SC、Songti SC、Helvetica、Menlo、Bahnschrift 与不存在字体哨兵；主页面与 iframe、Worker/OffscreenCanvas 的测量一致；
- CSS `@font-face src:local()` 别名无法绕过，SimSun、PingFang SC、Helvetica 等别名宽度均与 fallback 相同；
- 网页 URL 字体仍实际请求并参与排版（`FontFace.status=loaded`，测量宽度与 fallback 不同）；主页面和 iframe 的简中、繁中、日文、韩文、英文、货币符号与对勾显示正常，无方块。

### WebRTC

- 禁止：`RTCPeerConnection` 不可用，候选、SDP、`getStats` 和 DataChannel 均不存在。
- 真实（无代理）：API、UDP/TCP host、srflx、`getStats` 与同页 DataChannel 通过；宿主 IPv4/IPv6 和 mDNS 候选可见，符合“真实”语义。
- 真实（SOCKS 代理页面）：产品页保留 WebRTC API、SDP 与 TCP host 候选，但 Gecko 对代理页面保持 TCP-only，同页 DataChannel 不能连通。本轮把它记录为内核代理策略，不记作 UDP/媒体传输通过，也不宣称 macOS 上“真实”会绕过代理。
- 禁止 + 真实代理地区字体：真实代理出口解析为 US，字体预设应用，WebRTC 禁止。
- 伪装仍返回 `PRIVACY_WEBRTC_MASK_UNVERIFIED`，没有静默回退。

### 验证方式与结果

| 验证 | 结果 |
| --- | --- |
| 真实产品驱动（FirefoxBrowserDriver + 真实 macOS Camoufox） | 13 项通过：4 种模式、代理真实/禁止、masked 拒绝，含字体、iframe/Worker、CSS local、网页字体与内核身份 |
| 内核 preflight（4 模式） | 字体隔离、WebRTC 禁止/真实、候选与统计符合上述范围 |
| 模型／归档／MCP | 9 组通过 |
| Electron UI（macOS） | 5 项通过：重新生成保留、780px 无横向溢出、创建、编辑、IPC/SQLite 读回 |
| 单元／UI 测试 | 隐私运行时 11 项、UI 24 项通过 |
| TypeScript | types、desktop 检查通过 |

证据：[receipt.json](evidence/font-webrtc-macos/receipt.json)；同目录保留 preflight 报告、四张内核截图和两张 UI 截图。提交版本把实测公网 IPv4/IPv6 替换为文档地址（`203.0.113.10`／`2001:db8::10`），本机用户目录替换为 `$HOME`；原始值仅保留在本机 `.xiaojiu/font-webrtc-macos/`。

复现命令（macOS arm64；原生 Gecko/Electron 沙箱需要脱离 DSH 文件沙箱运行）：

```bash
export CAMOUFOX_INSTALL_DIR="$HOME/Library/Application Support/MultiZen/camoufox"
export MULTIZEN_PRIVACY_EVIDENCE_ROOT=.xiaojiu/font-webrtc-macos
node scripts/font-webrtc-preflight/macos-verify.mjs
node scripts/font-webrtc-preflight/verify-implementation.mjs
node scripts/font-webrtc-preflight/model-tests.mjs
yarn workspace @multizen/desktop exec electron-vite build
rm -rf apps/desktop/.privacy-build && cp -R apps/desktop/out apps/desktop/.privacy-build
node scripts/font-webrtc-preflight/ui-acceptance.mjs
node scripts/font-webrtc-preflight/macos-receipt.mjs
```

未完成：macOS x64 未实测；未做安装包/发布；未做公网 STUN/TURN、WAN 抓包或跨设备媒体；代理页面上的 UDP/媒体传输未认证；阿拉伯、印地文字与跨机器同名字体替换未验证。

## 验证结果

以下为 2026-12-05 Windows x64 的证据；macOS arm64 的补充结果见上一节。

| 验证 | 结果 |
| --- | --- |
| 模型／真实 SQLite／MCP／归档 | 9 组通过 |
| 内核门槛、偏好恢复、失败读回 | 9 项通过 |
| UI 组件与异步运行状态 | 23 项通过 |
| 真实产品 Firefox 驱动 | 12 项检查通过，含用户代理链与同 profile 模式恢复 |
| 完整 Electron UI | 5 项检查通过，覆盖宽屏、780px窗口、选择、创建、编辑、IPC/SQLite读回 |
| TypeScript | desktop、types、profile-manager、mcp-server 检查通过 |
| 三语言 | 简中、繁中、英文 key／插值检查通过 |
| 独立生产构建 | main、preload、renderer 构建通过 |

开发过程中的探针错误和早期失败报告保留在本机输出目录。表中使用最终通过的报告，不把中途超时或探针代码错误记成成功。

验收汇总：[receipt.json](evidence/font-webrtc-implementation/receipt.json)。原始报告、截图及日志位于 `<项目根目录>/.xiaojiu/font-webrtc-implementation/`；其中包含独立测试 profile，未递归清理。

## 后续开放条件

1. 提供受控公网 STUN/TURN 或具备适当权限的网络抓包环境，验证对端真实源地址、IPv6、失败回退和跨设备通信；通过后再开放伪装。
2. CloakBrowser 需要通过字体隔离、禁止和真实模式的原生契约验证，不能仅将界面选项解禁。
3. 新内核／新平台重新验证文件身份与能力；macOS x64、Linux 等其他平台仍未认证，阿拉伯、印地文字及跨机器字体替换另行补验。
4. 如需发布，继续做实际安装包升级与最终用户环境验收。本次未提交实现代码、未推送、未发布。
