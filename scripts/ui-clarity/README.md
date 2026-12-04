# 界面精简与功能回归

本次从 `master` 的 `473ad3b` 创建 `feat/ui-clarity`，使用独立工作区开发。原工作区的搜索与 Xray 开发不包含在本次变更中。

## 实现范围

| 要求 | 实现与验收 |
| --- | --- |
| 标题不配重复副标题 | 删除设置、代理管理、MCP 页面介绍；新建配置的隔离说明移入帮助；编辑配置保留真实保存状态 |
| 模块不堆常驻说明 | 设置、内核、代理、自动化、扩展与 MCP 的补充解释移入帮助；错误、不可用原因、待重启状态、删除后果及模型测试用量提示仍在相关操作处显示 |
| 更新时间集中到页脚 | 设置页只有一个页脚，显示版本与“上次检查更新”；没有新增免责声明；代理检测与调用记录保留其业务时间 |
| 按钮明确表达动作 | 明确复制地址／令牌／配置／连接说明、编辑规则、选择编辑器、按代理匹配时区与语言等操作，保留原调用参数 |
| 必要解释默认隐藏 | 统一 `HelpTip`，支持悬停、焦点、点击、Esc、外部点击和单气泡显示；在滚动、缩放和窗口边缘重新定位 |

代理列表区分“暂无代理”和“筛选无结果”，后者提供清除筛选操作。环境编号、草稿、自动保存与实际生效状态继续保留。

真实回归另发现：程序代理已成功保存后，后台代理目录通知会清除成功提示。现仅让目录通知失效检测结果，保存确认保留到下一次编辑或操作。新测试先复现失败，再验证修复；没有重复保存或放宽网络验证。

弹窗初始焦点跳过帮助按钮，避免默认打开气泡。气泡打开时第一次 Esc 仅关闭气泡，下一次 Esc 仍按原弹窗流程处理。

## 验证结果

- 223 项界面、语言、生命周期与应用代理测试通过。
- 60 项网络测试通过，包括真实本地 HTTP／HTTPS／SOCKS5 两跳连接和证书拒绝测试。
- 自动化套件 322 项通过；另指定本机 Chrome，在临时上下文和本地测试页通过 2 项真实浏览器报告测试，合计 324 项。
- 最后一次公共弹窗修改后，额外复验 17 项自动化界面与环境编号测试，全部通过；此复验不重复计入总数。
- 合计 607 个不同测试用例通过。
- TypeScript、三语言文案键／变量／复数检查、生产构建、Git 空白检查通过。
- 原有 Electron 三语言回归通过 17 项检查：包含真实文件锁导致的保存失败、草稿与指纹保留、重启恢复、本地 MCP 认证与接口、900×600／1280×800 和 125%／150% 内容缩放。
- 程序代理 Electron 回归通过 5 项检查：首次使用代理设置、重启恢复、保存失败回滚、切换直连、链式代理与内嵌新增。
- 新增 Electron 界面回归通过 6 组检查：三语言帮助交互、窄窗口、弹窗草稿及环境编号、真实剪贴板复制。已检查实际截图；缩放截图使用 Electron 原生捕获，避免 Playwright 截图裁剪。

结构化结果见 [verification.json](verification.json)。本次本地截图保存在 `.cache/ui-clarity-electron/`，原有 Electron 记录位于 `docs/audit/evidence/`。

## 复验

使用兼容 Node 22 的环境；本次为 Node 22.16.0、Yarn 4.5.0。先运行 Node 测试，再为 Electron 重建原生依赖，避免 SQLite ABI 混用。

在项目根目录安装锁定依赖：

```powershell
yarn install --immutable
cd apps/desktop
node scripts/check-i18n.mjs
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json
node node_modules/vitest/vitest.mjs run --config vitest.config.ts --maxWorkers=2
node scripts/test-network.mjs tests/network --maxWorkers=2
$env:MULTIZEN_REPORT_BROWSER_EXECUTABLE = '<Chrome 可执行文件>'
node node_modules/vitest/vitest.mjs run --config vitest.automation.config.ts --maxWorkers=2
node node_modules/electron-vite/bin/electron-vite.js build
node node_modules/electron-builder/cli.js install-app-deps
node scripts/test-i18n-electron.mjs
node scripts/test-app-proxy-ui-electron.mjs
node scripts/test-ui-clarity-electron.mjs
```

网络测试入口只向测试子进程提供合成证书信任，不修改系统或程序的证书设置。

## 验证边界

本次验证 Windows 开发态 Electron 的生产构建，使用独立临时用户数据与本地 MCP 端口。界面测试注入内核状态，不启动真实业务浏览器环境，不使用真实账号、生产代理或收费模型。真实 Chrome 测试仅访问本地测试页。未制作或安装发布安装包，未验证 macOS／Linux 桌面行为。内容缩放不等同于修改 Windows 系统 DPI。
