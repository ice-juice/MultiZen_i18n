# 默认搜索引擎 P0 验证

本目录保留原始 P0 内核探针，并包含后续阶段的独立验收脚本。原始 `run.mjs` 不接入正式设置页、环境数据或启动逻辑；后续脚本的范围分别说明。

## 当前实现与合入边界

2026-12-04，用户明确要求先合入 `main`，再启动程序进行人工测试。此授权允许在完整地址栏验收前合入代码；原 P0 `BLOCKED` 和人工 `NOT_RUN` 不因此改为通过。此次合入不包含远端推送或正式发布。

新环境在创建时复制全局默认（初始 Google）；选项只有 Google、Bing、DuckDuckGo。旧环境/旧归档保持未管理，明确选择才接管；运行中改选在下次启动应用，启动页独立。编辑取消管理保留浏览器当前行为。

Chromium 使用 `native-settings-v2`，只连接并操作本次后台设置目标，避免等待用户启动页首文档。Camoufox 为精确已验证的原包创建独立、全树校验的修复候选，按环境固定身份；生产路径不启用 Marionette。归档缺少候选缓存时可重建相同身份，损坏候选拒绝启动并保留可查询的失败尝试。

实施调整记录保存在本地 `docs/DEFAULT_SEARCH_ENGINE_ADJUSTMENTS.md`。主要已验证修正包括：停止后失败诊断独立为 `lastAttempt`、旧进程迟到退出不得影响重启后的新实例、慢启动页不阻塞搜索控制、独立打包资源集合避免重复复制、复用 stage 只保留当前编译输出。每条调整均记录原问题、理由和验证范围。

固定候选 `0.4.7-search.3` 的54项包内检查通过，摘要和范围见 [acceptance.json](acceptance.json)。这54项分别为安装包8项、依赖/配方8项、HTTP MCP/双内核26项、跨内核切换5项、旧环境接管2项和界面5项。真实地址栏、正常外部结果页、首次/重启及并行交叉搜索仍待人工验收；安装向导、覆盖升级、卸载、真实账号登录和所有平台/代理线路未据此认定通过。可重建脚本入库，浏览器数据、凭据、安装包和原始运行日志留在忽略的本地目录。

## 人工试用后的修正

2026-12-04，用户反馈了此前自动用例未覆盖的两个条件，修复候选为 `0.4.7-search.4`：

- 程序代理连接测试：GitHub仓库可访问，但尚无可访问的最新发布版本，`releases/latest`返回404；旧逻辑把它误报为网络失败。新返回契约区分传输失败与HTTP状态，界面三语提示无可访问版本、限流、拒绝访问或代理认证，保留原代理线路。
- Camoufox启动：固定内核在 `dependentlibs.list` 完整路径达到260个UTF-8字节时弹XPCOM错误；同一份文件在259字节可启动。候选目录改用完整64hex摘要，完整candidateId/manifest身份保留，旧长目录验证后复制到短布局并存。若短路径仍超过限制，启动前返回明确错误。

`test-app-proxy-live.mjs`验证真实Electron经本机SOCKS5的HTTP分类；`test-camoufox-path.mjs`覆盖旧长目录与三引擎实际启动；`verify-camoufox-path-rejection.mjs`覆盖短目录仍过长时拒绝且不写采用标记；`packaged-user-fixes.mjs --manifest <固定search.4清单>`执行最终包的长目录迁移、三引擎、重启及代理库界面回归。验证不操作用户的代理库或运行环境。旧54项是search.3当时的独立结果，不被改写成已覆盖上述缺陷。

从项目根目录运行，明确提供已安装的内核路径：

```powershell
& '<Node 可执行文件>' scripts/search-engine-p0/run.mjs `
  --cloak-binary '<CloakBrowser 目录>/chrome.exe' `
  --camoufox-root '<Camoufox 目录>'
```

可用 `--only cloakbrowser` 或 `--only camoufox` 单独复现。当前探针限 Windows x64；使用项目已有 Electron、Playwright、camoufox-js 和 Electron ABI 的 better-sqlite3，不重建或替换现有依赖。

每次运行在 `.runtime/run-<UTC 时间>/` 创建新环境，输出 `report.json`、进程日志和截图；最近结果另存 `latest-report.json`。正式报告中的文件路径使用占位符。`.runtime` 是本任务的数据目录，不进入 Git。

退出码：`0` 为完整 P0 验收通过，`2` 为存在未通过或未完成的放行条件，`1` 为测试脚本/清理错误。当前没有桌面原生输入工具，CloakBrowser 的真实地址栏输入验收会明确标为未执行，因此配置验证成功也不会返回完整通过。

验证内容：

- CloakBrowser：等待真实搜索服务完成初始化，在设置页添加三个提供者；逐个设为默认并读取实际值；每个选择分别重启读回；同时启动两个不同默认值的环境，再关闭一个检查另一个；另记录偏好预置和扩展覆盖路径的结果。
- Camoufox：使用完整 `launchOptions` 指纹生成路径；通过专用本机 Marionette 连接读取原生搜索服务状态、逐个尝试配置前置条件；重启和另一独立环境分别复现；不修改随包策略或资源。
- 两种内核的可执行文件、核心库/资源在验证前后计算 SHA-256，验证没有修改安装内容。

Camoufox 诊断会临时启用 Marionette。此候选内核实际监听 2828；探针先检查该端口空闲，连接后核对浏览器报告的配置目录，避免连接其他环境。诊断结束后关闭本任务浏览器，生产启动参数保持原样。P1/P2 不应直接照搬该诊断权限设置。

读取 Camoufox 随包源代码证据：

```powershell
& '<Python 可执行文件>' scripts/search-engine-p0/inspect-camoufox.py `
  --engine-root '<Camoufox 目录>' `
  --output 'docs/audit/evidence/search-engine-p0/camoufox-source.json'
```

此步骤只读取 ZIP 资源中的指定源码及策略，保存摘要和带行号的片段，不解包覆盖内核。报告以实际二进制摘要为准，不能将一个版本的结论外推到新版或其他平台。

`latest-report.json` 中可能包含上游内核自行预置的其他引擎名称，这是原始读回证据。MultiZen 拟实现的选择列表仍仅限 Google、Bing、DuckDuckGo。

## Camoufox 派生候选的 P2 验证

原 P0 不通过报告继续保留。以下脚本编译当前生产适配模块，在 `.runtime/production-candidates` 生成独立候选，原始安装不变；默认测试不启用 Marionette。

```powershell
& '<Node 可执行文件>' scripts/search-engine-p0/camoufox-candidate-run.mjs '<原始 Camoufox 目录>' --production
```

验证三引擎首次/重启、取消管理、双环境隔离以及固定候选完整性。单独的 `CAMOUFOX_SEARCH_CANCEL_RACE=1` 模式测试管理 Google 后通过原生服务改为 Bing、取消管理后无远程调试重启保留 Bing，并测试网络代理不可达时的搜索服务初始化。

`CAMOUFOX_SEARCH_E2E=1` 模式仅用于验收：通过测试专用 Marionette chrome context 定位实际地址栏 `#urlbar-input`，发送关键词和 Enter，记录 native URI、导航请求及查询编码；不使用 `page.goto()` 打开搜索 URL。该模式先检查 2828 空闲，再核对连接浏览器的 profile 路径。生产驱动没有这组调试参数。报告的 `OBSERVED` 不表示全部端到端验收通过：仍需按请求失败、加载中、站点验证、正常结果页分别判断。

首次构建复制并验证约 981 MB/504 文件，需给测试留出足够时间；后续复用已固定候选。开始新运行前必须确认旧运行已经退出，不能把一次观察超时当成进程终止。诊断源码、实现调整和验证边界见 `<项目根目录>/docs/DEFAULT_SEARCH_ENGINE_CAMOUFOX_NOTES.md`。

## P4 打包界面与数据兼容验收

```powershell
& '<Node 22 可执行文件>' scripts/search-engine-p0/packaged-ui.mjs `
  --manifest '<本次构建 manifest 的绝对路径>' `
  --previous-executable '<旧版 win-unpacked/MultiZen.exe 的绝对路径>' `
  --engine-cache '<已有 CloakBrowser 缓存目录>'
```

`--manifest` 必填；另外两个参数可选。`--engine-cache` 指向包含 `current.json` 与版本目录的缓存，缺省读取当前用户 MultiZen 的 CloakBrowser 缓存。脚本将实际内核复制到 `.runtime/ui-*/user-data` 后启动打包应用，通过真实 bootstrap 状态等待就绪，不注入引擎 ready 事件。

验收涵盖设置/新建/编辑三处选择、无百度选项、真实 HTTP MCP 更新与打开编辑器的同步、实际 Chromium 启动与运行中改选/取消管理、三语控件截图、应用重启持久化。提供旧版路径时，还使用同一独立数据目录验证旧包创建的预留搜索值在新包保持未管理，以及新包管理值在旧包仅编辑元数据并再次升级后保持。此项不启动旧包 Camoufox，也不宣称浏览器内部 profile 格式可回退。

结果与截图写入 `docs/audit/evidence/search-engine-p4/ui-*/`，最近机器结果另存 `packaged-ui-report.json`。截图需另行视觉检查；脚本通过不代表真实地址栏查询、外网结果页、Camoufox 打包启动或安装程序验收通过。

遇到已经另行确认的浏览器阻塞时，可加 `--skip-browser-launch` 完成独立表单与数据兼容链；结果为 `PARTIAL`，不会记录真实启动通过。随后使用 `--manifest '<当前构建>' --runtime-report '<已完成的独立 UI report.json>'` 复用任务自有目录并创建新专用环境，只验当前包表单/截图和真实运行态；不重复复制内核或冒充重跑前轮旧包矩阵。可设置进程环境 `DEBUG=pw:api` 保留 Playwright 调试流。
