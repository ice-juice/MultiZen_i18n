# 网络管理回归与真实应用验收

在项目固定的 Node 版本和 Yarn 依赖安装完成后运行。所有浏览器和 Electron 验收使用独立数据目录，不能指向正在使用的环境目录。

## 自动回归

在 `apps/desktop` 下执行：

```sh
yarn vitest run --config vitest.network-management.config.ts
yarn typecheck
yarn check:i18n
```

部分 TLS 代理测试使用测试证书。将 `NODE_EXTRA_CA_CERTS` 设置为本目录下 `tests/fixtures/network-test-cert.pem` 的绝对路径后再启动 Node。该设置仅用于测试进程，不修改系统证书。

覆盖网络草稿展开顺序、选择器交互、代理三分类、图标提示、完整 VLESS 配置判重、独立实例、数据库事务回滚、失败启动重试以及现有网络回归。

## 真实 Electron 界面

先构建桌面应用，再在项目根目录执行：

```sh
MULTIZEN_QA_ELECTRON=/path/to/electron node scripts/network-management-ux/verify-electron.mjs
```

Windows PowerShell 请用 `$env:MULTIZEN_QA_ELECTRON='...'` 设置环境变量。需要匹配 Electron 33.4.11 的 `better-sqlite3` 原生模块。

脚本通过真实 preload/IPC 写入隔离测试数据，验收完整创建、重复复用、独立实例、弹窗键盘交互、表单顺序、760px 窄窗口、图标气泡。输出到 `.cache/network-management-ux/electron/`。停止状态的 Xray 测试数据不构成远端节点连通性证据。

## 可选的真实 CloakBrowser DNS 路由验证

在 `apps/desktop` 下将 `MULTIZEN_DNS_LIVE_CLOAK_BINARY` 指向已安装的 CloakBrowser 可执行文件，再运行：

```sh
yarn vitest run --config vitest.network-management.config.ts tests/dns-route-live.test.ts
```

未设置该变量时自动跳过两个真实浏览器用例。测试使用生产 `ChromiumBrowserDriver`、`ProfileNetworkService` 和隧道实现；注册表、Geo 结果与本地代理对端是测试注入。所有目标由回环代理接收，不访问真实 VLESS 节点，不切换系统代理/VPN。

检查 HTTP→SOCKS5、SOCKS5→SOCKS5 两条线路是否把出口主机名及网站主机名原样交给对应代理；在拒绝目标连接后的 5 秒内观察是否发生直连；确认 `198.18.0.1` 字面地址原样传递。浏览器未在该窗口内结束失败导航时，测试主动停止导航并记录超时，不宣称已完成错误页面呈现。

输出 `.cache/network-management-ux/dns/route-report.json`，含二进制 SHA-256、去重后的代理请求、导航结果和清理结果。此测试不覆盖用户 Mac、操作系统全部 DNS 流量、实际 VPN fake-IP 映射，也不能单独证明完全没有 DNS 泄漏。

## 指定代理的真实外网验证

`verify-proxy-live.mjs` 使用真实应用 IPC 创建环境代理和 CloakBrowser 环境，执行分阶段诊断，再通过该环境访问 PING0 与 BrowserLeaks。只在有明确授权的本地 SOCKS5 服务时运行：

```sh
MULTIZEN_LIVE_PROXY=socks5://127.0.0.1:10808 \
MULTIZEN_DNS_LIVE_CLOAK_BINARY=/path/to/146.0.7680.177.5/chrome.exe \
MULTIZEN_QA_ELECTRON=/path/to/electron \
node scripts/network-management-ux/verify-proxy-live.mjs
```

Windows 使用对应 `$env:...` 设置。指定的内核目录以只读用途的目录链接接入隔离数据目录；脚本不下载、不切换系统代理、不改写已有环境。测试结束关闭自己创建的浏览器与应用，保留测试环境数据和报告供核对。结果在 `.cache/network-management-ux/proxy-live/`，截图包含检测站显示的出口 IP，仅适合本地核对。

应用里的“分阶段网络诊断”可在环境代理、代理编辑、环境联网配置及 Xray 实例中展开。固定目标包含基础连通性、PING0 页面、PING0 随机探针及 BrowserLeaks 页面；主程序使用与环境相同的代理跳列表，报告明确区分该请求结果与浏览器 DNS 泄漏检测。报告有总超时、阶段耗时、HTTP 状态和脱敏导出；系统/PAC 未确定的线路不自动用直连代测。
