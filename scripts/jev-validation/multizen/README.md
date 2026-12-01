# MultiZen 双内核与 Playwright 基础验证

结果：**14 项通过，0 项失败**。证据：[evidence.json](evidence.json)。

本验证使用分支基线 `cfd942b9db11c8631885c1c8c9ac4941703a4aba` 的实际 `ChromiumBrowserDriver`、`FirefoxBrowserDriver`、`CdpSession`、指纹生成与 Firefox 指纹映射代码，在独立 Electron 进程中执行。

## 已确认

- CloakBrowser 经 MultiZen 驱动启动，原 CDP 会话保持连接时，Playwright 1.60 可以 `connectOverCDP` 接入。
- 接入前后测得的 UA、platform、language/languages、时区、screen、viewport、DPR、硬件并行度及 webdriver 字段一致；合成 Cookie、localStorage 和表单草稿保留。
- Playwright 断连后，MultiZen 所有的浏览器仍在运行，原 CDP 会话可以继续读取草稿。
- Camoufox 经实际 FirefoxBrowserDriver 启动，其 Page/context 可以被普通 Playwright 操作借用，不需要 CDP。
- 两个内核均完成中文整段输入、下拉、复选框、点击、带一次副作用计数的查询、iframe 输入、开放 shadow DOM 点击。
- 显式持有原 Page 时，同 context 创建／关闭其他测试页不会丢失原页草稿。
- Camoufox 普通操作后，原驱动仍能列出标签页，测得的指纹字段与合成登录标记保持。

运行版本：Electron 33.4.11、内嵌 Node 20.18.3、Playwright Core 1.60.0、CloakBrowser 146.0.7680.177、Camoufox 152.0.4-beta.30。启动脚本使用外部 Node 24.14.0 只做 esbuild 和进程管理。证据包含实际使用的两个引擎可执行文件 SHA-256。

## 隔离与证据边界

- profile 目录、Electron userData/sessionData 和页面均由本测试新建；页面服务仅监听 loopback，没有读取用户 profile 或账号。
- profile catalog 用内存对象提供，bootstrap 使用现有引擎缓存，不运行 UI、真实数据库迁移或引擎下载。
- Chromium 和 Camoufox 的启动及执行驱动是真实产品源代码，没有使用浏览器驱动替身。
- Camoufox 通过测试专用的私有字段访问取得 context；生产仍需正式借用接口，不能把这个访问方式直接产品化。
- 既有代理系统未纳入该组网络测试；所测浏览器页面只访问本地 fixture。
- 不调用 Jev；不证明每环境产品开关已实现，也不证明一般网站兼容、反检测不可识别或 DSH 自动接管。
- 没有调整引擎、用户数据或用户全局设置。任务结束只关闭本测试创建的两个浏览器环境及 Electron host。

测试准备阶段曾出现两个已修正的问题：构建器漏映射 settings-store 的 TypeScript 源码；fixture 的包裹式 select 标签含选项文本，导致 exact label 匹配错误。它们作为原始运行日志保留在缓存，不被列为上游／内核缺陷。修正后完整双内核流程重新执行，产生当前 PASS 证据。

## 复现

```powershell
& '<Node 可执行文件>' scripts/jev-validation/multizen/run.mjs `
  --dependency-root '<已安装桌面依赖的项目根目录>' `
  --cloak-binary '<现有 CloakBrowser 的 chrome.exe>' `
  --camoufox-root '<现有 Camoufox 引擎目录>'
```

不下载依赖或浏览器。脚本在 `.jev-validation/multizen/` 创建指向已有桌面依赖的 junction、编译包和独立运行目录。只读取引擎目录；所有测试 profile 数据落在独立运行目录。

此验证是 P0 可行性证据。P1 仍需正式 Page 所有权接口、环境 generation、精确 tab、统一锁及普通 MCP 工具；真实模型与本产品的完整结合应在后续阶段独立验收。
