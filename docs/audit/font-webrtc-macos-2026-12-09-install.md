# macOS 字体与 WebRTC：MAC-04 完整应用与安装产物验收

日期：2026-12-09。状态：**MAC-04 已完成（PASS_WITH_FINDINGS）**。macOS arm64 的实际 DMG/ZIP、ad-hoc 签名 `.app`、DMG 安装副本和完整应用链路已验收；字体/WebRTC 能力与 MAC-02/MAC-03 一致。签名/公证、升级回滚、macOS 13 和 Xray 运行时仍单独保留为待验。

## 1. 候选与产物

| 项 | 值 |
| --- | --- |
| 源码提交 | `3183e012`（`feat(privacy): enable native macOS font preset`） |
| 包收据 sourceCommit | `3183e012…`，与源码一致 |
| 应用版本 | 0.4.7，`com.multizen.desktop` |
| 架构/最低系统 | arm64 / `LSMinimumSystemVersion 11.0` |
| DMG | 136,507,230 B，SHA-256 `07b9999c…e0820d` |
| ZIP | 130,616,114 B，SHA-256 `5921cc5d…3ffcc4` |
| `latest-mac.yml` | DMG/ZIP 的 sha512 与大小均与实测一致 |
| 安装副本 | DMG 只读挂载后 `ditto` 复制，`codesign --verify --deep --strict` 通过 |
| 安装可执行文件 | SHA-256 `2747c3d5…31d5655`，Mach-O 64-bit arm64 |
| Xray 资源 | 运行时 26.11.9，manifest schema 2；core `ad32b46b…`、host `99ee4e01…` 与包收据一致 |

## 2. 签名、Gatekeeper 与公证

- `codesign -dv`：`Signature=adhoc`，`TeamIdentifier=not set`；无 Developer ID/Authority/Timestamp。
- `spctl --assess --type execute`：`rejected`（code 3），符合 ad-hoc 未公证构建的预期。
- `stapler validate` 无法执行：当前只有 Command Line Tools，`stapler` 需要 Xcode；未公证/未装订是实际状态，不是通过。
- 未进行 Developer ID 签名、公证、装订、发布。首次启动仍需右键打开或 `xattr -cr`；本次从本地构建的 DMG 复制，未带 quarantine。

## 3. 完整应用验收

使用 DMG 安装副本、专用临时 userData、克隆的已测量 Camoufox 内核；通过真实 UI → IPC → SQLite → 生产 Firefox 驱动：

| 流程 | 结果 |
| --- | --- |
| 打包应用启动与原生身份 | `app.isPackaged=true`、0.4.7、arm64、隔离 userData |
| 新建 + 启动 | UI 新建、macOS persona、`camoufox-mac-v1` 固定 US、WebRTC 禁止；启动后 `privacyState.applied`，`fontPreset=camoufox-mac-v1:US`，`engineIdentity=617a3652…` |
| 编辑自动保存 | 地区改为 TW 并经 IPC/SQLite 读回；重新生成指纹保留显式策略 |
| 取消/关闭编辑 | **发现：当前 ProfileEditSheet 为自动保存，关闭会 flush，未实现“取消不落库”**；已记录，未伪造通过 |
| 重启环境 / 切换内核 | 同 profile 重启仍应用 TW；Camoufox ↔ CloakBrowser 切换保留隐私策略，再切回 |
| 代理事实 | 独立代理 profile + 共享 IPC 探测真实 SOCKS 出口为 US；未修改已有 network-managed profile |
| 导出/导入归档 | 真实 IPC 归档往返保留 `camoufox-mac-v1` + WebRTC 禁止，运行结果不进入归档 |
| MCP HTTP | 本地 Bearer 连接、工具列表、`list_profiles`、`update_profile` 更新隐私并读回 |
| 不支持策略 | Windows 字体修订在 macOS UI 显示跨平台警告；启动被 `PRIVACY_FONT_PRESET_UNSUPPORTED` 阻止 |
| 三语言 / 窄屏 | zh-TW、en、zh-CN 切换并重载；780px 无横向溢出 |
| 重启应用 | 同 userData 重启后 SQLite 策略与打包身份保持 |

打包应用 UI 11 项检查全部通过；DMG 安装副本上同一 11 项再次通过。

## 4. 内核定位与资源

- 应用启动时 `engineRouter` 在隔离 userData 的 `camoufox/` 找到已克隆的已测量内核；`CamoufoxBootstrap` 设置 `CAMOUFOX_INSTALL_DIR`，生产驱动启动前校验平台清单。
- 内核：`152.0.4-beta.30`，可执行文件 SHA-256 `e468f25a…00b33`；资源布局为 `Camoufox.app/Contents/Resources`。
- 运行身份 `617a3652…` 与 MAC-03 的 `camoufox-mac-v1` 内核身份一致；字体预设 `camoufox-mac-v1:US`。
- 包内 Xray 资源独立校验；`manifest.runtime.json`、core/host 摘要与 package receipt 闭合。

## 5. 发现与待验

1. **编辑取消语义**：当前 ProfileEditSheet 自动保存，关闭即 flush；计划中的“取消编辑不落库”未实现。此为既有的通用编辑行为，不是字体/WebRTC 回归；需要产品决定是否补 discard/undo。
2. **Xray preflight**：打包启动 smoke 到达 UI，但 `XRAY_PREFLIGHT_FAILED`；该 smoke 不是字体/WebRTC 验收项，Xray 传输/资源运行仍待独立验证。
3. **签名/公证**：仅 ad-hoc；Gatekeeper 拒绝；无 Developer ID、公证、装订。
4. **升级/回滚**：未执行安装包升级、降级、自动更新或旧版本回滚。
5. **macOS 13**：仅在 macOS 26.7 验收；`LSMinimumSystemVersion=11.0`，macOS 13 仍为既有待验项。
6. **darwin/x64**：无 x64 机器与候选产物，保持未测。
7. **Windows 回归**：共用字体资源、类型、MCP、UI 和验证器已变化；Windows 端需按共用文件做定向原生回归。
8. **代理 UI**：使用独立代理 profile 与共享 IPC 验证；未在已有 network-managed profile 上执行 UI“匹配代理”。

## 6. 能力矩阵

| 宿主 | 模拟设备 | WebRTC 禁止/真实 | 伪装 | 字体预设 | 安装产物 |
| --- | --- | --- | --- | --- | --- |
| darwin/arm64 | macOS | 已验证（MAC-02 + 打包 UI/驱动） | 阻止 | 已验证 `camoufox-mac-v1`（MAC-03 + 打包 UI/驱动） | DMG/ZIP 安装副本通过；ad-hoc |
| darwin/arm64 | Windows | 已验证（MAC-02 + 打包 UI/驱动） | 阻止 | 已验证 `camoufox-mac-v1`（MAC-03 + 打包 UI/驱动） | 同上 |
| darwin/x64 | macOS/Windows | 未测 | 阻止 | 未测 | 无 x64 产物/机器 |
| win32/x64 | Windows | 2026-12-08 已验证 | 阻止 | 2026-12-08 已验证（`camoufox-win-v1`，历史） | 未重跑 |
| win32/x64 | macOS | 2026-12-08 已验证 | 阻止 | 不适用 | 未重跑 |
| win32/arm64 | Windows | 未测 | 阻止 | 未测 | 未测 |
| linux/x64 | Linux | 未测 | 阻止 | 未测 | 未测 |

## 7. 证据与复现

- [receipt.json](evidence/font-webrtc-macos-2026-12-09-install/receipt.json)
- [capability-matrix.json](evidence/font-webrtc-macos-2026-12-09-install/capability-matrix.json)
- [ui-report.json](evidence/font-webrtc-macos-2026-12-09-install/ui-report.json)
- [artifact-report.json](evidence/font-webrtc-macos-2026-12-09-install/artifact-report.json)
- [evidence-index.json](evidence/font-webrtc-macos-2026-12-09-install/evidence-index.json)
- 截图：[创建](evidence/font-webrtc-macos-2026-12-09-install/create.png)、[主界面](evidence/font-webrtc-macos-2026-12-09-install/main.png)、[不支持策略](evidence/font-webrtc-macos-2026-12-09-install/unsupported.png)

```bash
yarn workspace @multizen/desktop build:mac:arm64
MAC04_APP="$PWD/apps/desktop/release/xray-packages/<run>/darwin-arm64/mac-arm64/MultiZen.app/Contents/MacOS/MultiZen" \
  node scripts/font-webrtc-preflight/macos-mac04.mjs
MAC04_ARTIFACT_DIR="$PWD/apps/desktop/release/xray-packages/<run>/darwin-arm64" \
  node scripts/font-webrtc-preflight/macos-mac04-artifact.mjs
# 用 artifact 脚本产出的 Applications/MultiZen.app 再跑一次 macos-mac04.mjs
node scripts/font-webrtc-preflight/macos-mac04-receipt.mjs
```

## 8. 下一步

- MAC-05：公网 STUN/TURN、IPv6、跨设备 DataChannel/音视频、代理断连与失败回退；未完成前 `masked` 继续返回 `PRIVACY_WEBRTC_MASK_UNVERIFIED`。
- 若发布：Developer ID、公证、装订、升级/回滚、macOS 13 实机、Windows 原生定向回归，以及 Xray preflight 的独立修复/验证。
