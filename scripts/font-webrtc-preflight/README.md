# Windows 字体验收

生产路径：`verify-implementation.mjs --local-only` 使用真实 Electron/Firefox 驱动、隔离 profile 和本地页面，验证受控字体、WebRTC 独立配置及恢复默认后的初始 CSS、动态 CSS、FontFace 实际排版。`model-tests.mjs` 验证真实 SQLite、MCP 和归档合同。

执行器使用 Node 22.23.5。生产驱动入口使用 Electron 33.4.11 和与其 ABI 匹配的运行依赖，可设置 `MULTIZEN_PRIVACY_ELECTRON_PATH`、`MULTIZEN_PRIVACY_RUNTIME_MODULES`、`MULTIZEN_PRIVACY_ENGINE_DIR`。不要为测试覆盖正在使用的原生依赖。

`ui-acceptance.mjs` 使用隔离 userData 测试真实界面。`MULTIZEN_PRIVACY_BUILD_DIR` 指向 main/preload/renderer 构建目录；`MULTIZEN_PRIVACY_PACKAGED_EXE` 指向最终候选 exe 时，直接验证打包后的应用。包含 CloakBrowser 字体控件禁用、键盘可达的原因气泡、保存读回、重新生成和恢复默认。

## 同名字体与回退实验

仅 Windows x64：

```powershell
$env:CAMOUFOX_INSTALL_DIR = '<已校验 Camoufox 目录>'
$env:MULTIZEN_PRIVACY_RUNTIME_MODULES = '<当前 Node ABI 的 apps/desktop/node_modules>'
$env:MULTIZEN_FONT_CONTROL_BROWSER = '<普通 Chrome 或 Edge exe>'
python scripts/font-webrtc-preflight/font-origin-acceptance.py '<Node exe>' '<不存在的任务输出目录>'
```

该入口从已验 OFL Cousine 生成同名 Arimo 和独有名称的测试字形，仅通过 `AddFontResourceExW` 临时注册到当前 Windows 会话；不写系统字体目录或安装注册表。`finally` 对已注册的资源逐个调用 `RemoveFontResourceExW` 并记录结果。普通 Chrome 必须先证明两种字体确实可见，否则实验失败，不能将无效注入算作隔离成功。

在注入前后，分别启动新的 Chrome 和 Camoufox，验证：

- CSS Arimo 的 DOM/Canvas 度量与从已校验字体字节加载的网页参考字体一致。
- 同名宿主资源不改变 CSS、本地字形匹配及 system-ui；独有宿主字体不能通过普通字族、local 别名、iframe 或 Worker 暴露。
- 静态 CSS 与动态 FontFace 都能从不可用的 local 源回退到实际 URL 字体。

Camoufox 的部分 local-only 名称仍会回退到通用字体，原始报告会记录 `localOnlyUnavailable`；这不是“local 功能全部正常”。检查使用实际排版及真实请求，不把 `FontFace.status=loaded` 当作成功依据。本实验只证明给定 Windows/内核/样本下的行为，不是所有字体文件来源的形式证明，也不覆盖原生 Mac。

完整桌面回归涉及本地 HTTPS 夹具，按 `apps/desktop/scripts/test-network.mjs` 的契约设置 `NODE_EXTRA_CA_CERTS` 为仓库的 `tests/fixtures/network-test-cert.pem`；只在测试进程内生效，不关闭 TLS 验证。
