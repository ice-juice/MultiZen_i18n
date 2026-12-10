# macOS 默认字体与 Xray preflight 修复及复验

日期：2026-12-10。基线：`7cf460f0`。状态：源码修复和 Windows 回归完成，**用户已确认 Mac 默认字体和 Xray preflight 修复验证通过**。本次两项缺口按用户反馈关闭，正式发行资格仍由独立门禁判定。

修复源码提交：`cfc0e3b1`。当前 Windows 验证与源码绑定见 [receipt.json](../audit/evidence/macos-repair-2026-12-10-windows/receipt.json)。

2026-12-10 验收更新：修复已通过 `main@1d2bdefe` 推送，随后用户确认“Mac 默认字体和 Xray preflight 修复 已验证通过”。该结论来自 Mac 端反馈；当前 Windows 会话未代跑 Mac 测试。更新时已同步远端 `main`，尚无新增的 Mac 原始报告、运行收据或安装包摘要入库，因此不推定实际测试提交、逐项测试数量、拒绝授权路径或其他平台资格。原 MAC-03/MAC-04 历史报告及失败原件继续保留。

发布状态已另行检查：当前 `0.4.7` 的 M0–M5 完成，M6 仍为 `in_progress`，`runtimeAcceptance` 与 `installerVersionAcceptance` 均为 `false`；发布检查返回 `XRAY_ACCEPTANCE_INCOMPLETE: M6`。两项修复通过不替代 M6 的跨平台运行与安装版本验收。

## 1. 默认字体

原 [MAC-03](../audit/font-webrtc-macos-2026-12-09-fonts.md) 已记录：恢复内核默认后，原生 `config.fonts` 再次阻断 FontFace API。合并后的默认字体兼容处理仅启用 Windows x64，macOS arm64 没有执行它。

本次为已支持的 macOS arm64 启用同一处理：保留启动器生成的默认系统字体名单，将名单交给 Gecko `font.system.whitelist`，移除同时影响网页 FontFace 的原生 `fonts` 字段。保持默认 spacing seed、timezone、其余指纹字段与 WebRTC 请求。未知平台和 macOS x64 不扩展能力。

原生 runner 的默认、受控、重启、恢复默认现在都要求三条网页字体路径真实工作；逐次记录请求增量，不用之前模式累计请求冒充本次请求。检查初始 CSS、动态 CSS、FontFace API 的 DOM/Canvas 实际排版，不仅看 `loaded`。恢复默认后，受控预设的 fallback/WebRTC 偏好释放；用于默认兼容的 whitelist 仍由应用登记所有权，名单恢复为启动器生成的默认内容。

## 2. Xray preflight

已用确定性时间推进复现旧代码缺陷：资源校验通过后，系统加密授权耗时 15 秒并成功返回，随后回环步骤因总计 10 秒的期限已过而直接抛出 `XRAY_PREFLIGHT_FAILED`，回环监听根本未执行。

修复为：

- 资源定位和校验共用 10 秒预算，超时报 `XRAY_PREFLIGHT_TIMEOUT`。
- 保持实际 `checkEncryption()` 加密/解密校验；拒绝、加密不可用仍返回 `PROXY_SECRET_UNAVAILABLE`。
- 显式 preflight 在系统授权成功后才开始独立的 2 秒回环检查，失败报 `XRAY_LOOPBACK_FAILED`。
- 实例 enable/restore 仍受原有绝对启动期限约束；不自动重试、不跳过加密、无明文或模拟 Keychain 回退。
- 三语言错误提示区分资源超时与本机回环失败，不再把所有失败都引导为“修复安装”。

**历史归因边界**：原 MAC-04 只保留通用错误码，没有记录当时失败阶段。该超时缺陷能产生相同错误，用户已确认本次修复验证通过，但这不追溯证明原失败的唯一原因。同步 safeStorage 调用由操作系统控制，JS 定时器不能取消仍在等待的系统授权；本次没有宣称解决所有 Keychain 阻塞。

## 3. 收紧原生验收

`macos-mac04-artifact.mjs` 不再读取硬编码的旧包收据和旧失败 smoke 后返回 PASS：

1. 要求 native darwin/arm64、显式产物目录及对应包收据。
2. 校验包收据、运行清单与当前 Git HEAD 的源码身份，core/host 摘要一致。
3. 对本次 DMG 安装副本重新执行 `product-package-smoke.mjs`，绑定实际 exe 摘要。
4. 要求真实系统加密、回环检查和正常退出全部通过；有旧失败、错误平台、错误包、旧源码、mock Keychain、强制 password-store 或部分 PASS 均拒绝。
5. smoke 记录 `preflightElapsedMs`。ad-hoc 签名、公证及最低系统的原限制继续保留。

## 4. 当前验证

- Mac 默认字体与 Xray preflight：用户已确认修复验证通过；原始报告尚未入库，反馈范围仅为这两项缺口。
- 默认字体/隐私合同：27 项通过，其中新增 3 个 Mac 默认模式用例；修复前这 3 项失败。
- Xray 运行时：34 项通过；新增的系统授权耗时用例在旧代码失败、修复后通过，同时覆盖拒绝授权、资源超时、回环失败/超时和实例总期限不放宽。
- 网络及既有桌面相关回归：45 文件，578 项通过、6 个既有平台条件跳过，0 失败；包含上述 Xray 运行时测试，不能重复累计。
- Mac 产物资格合同：12 项通过，属于模拟收据验证，不是 Mac 机器测试。
- Windows 原生 Firefox 生产驱动：22 项通过，包括恢复默认后网页字体正常。
- Windows 原生 Electron 33.4.11：当前生产 VlessRuntimeService、真实 safeStorage、已验 Xray 资源和实际回环监听通过；没有启动公网 Xray 线路，不证明 Mac Keychain。
- desktop TypeScript、三语言、生产构建通过；Mac runner 已编译检查，未在 Windows 执行。
- 发布合同 7 项通过；M6 门禁未修改，未创建 tag/Release。

## 5. Mac 复验命令与证据归档要求（保留）

以下保留本次交接时的执行步骤，供结果归档及后续回归复用；两项缺口的当前状态以上述用户验收反馈为准。

先拉取本修复所在的最新 main。使用真实 arm64 Mac、已验 Camoufox `152.0.4-beta.30` 和项目锁定依赖。先记录 Git HEAD 与工作区状态，使用新的任务输出目录。

默认字体原生复验：

```bash
MAC03_LOCAL_ONLY=1 \
MULTIZEN_MAC03_OUT="$PWD/.xiaojiu/font-webrtc-macos/mac03-repair-$(date +%Y%m%d-%H%M%S)" \
node scripts/font-webrtc-preflight/macos-fonts.mjs
```

要求 baseline、fonts-disabled、fonts-real、fonts-restarted、restored 的网页字体检查全部通过；默认/恢复后 PingFang、Heiti、Songti 可见，受控模式隐藏。保留新输出中的四张字体页面截图。此命令不做公网 STUN 或代理地区认证。

然后以同一提交构建新的 ARM64 应用：

```bash
yarn workspace @multizen/desktop build:mac:arm64
```

使用构建日志中本次返回的真实产物目录与 `package-receipt.json`，不要复用旧 run 的路径：

```bash
MAC04_ARTIFACT_DIR="$PWD/apps/desktop/release/xray-packages/<本次 run>/darwin-arm64" \
MAC04_PACKAGE_RECEIPT="$PWD/apps/desktop/release/xray-staging/<本次 run>/darwin-arm64/package-receipt.json" \
MULTIZEN_MAC04_ARTIFACT_OUT="$PWD/.xiaojiu/font-webrtc-macos/mac04-repair-$(date +%Y%m%d-%H%M%S)" \
node scripts/font-webrtc-preflight/macos-mac04-artifact.mjs
```

该入口会挂载 DMG、复制到任务内 Applications、校验 ZIP 与签名，再启动安装副本执行真实 preflight。系统要求 Keychain 授权时由操作者处理；不更改 Keychain ACL、关闭加密或添加 mock 开关。需额外验证允许/拒绝授权两种结果；拒绝必须保持失败。

保存本次 `mac03-report.json`、字体截图、`artifact-report.json` 及其内引用的 `product-smoke.json`，记录源码和包摘要。不要运行旧的 `macos-mac03-receipt.mjs` / `macos-mac04-receipt.mjs` 覆盖历史 2026-12-09 证据：它们带有历史路径/统计与限制描述，需要在新日期单独整理这次结果。

若 preflight 仍失败，保留此次错误码与耗时：资源检查、加密拒绝/不可用、本机回环分别处理；通用失败仍不能直接归因为内核损坏。即使两项原生复验通过，Intel Mac、macOS 13、安装升级回滚及跨平台 M6 等资格仍按各自任务继续。
