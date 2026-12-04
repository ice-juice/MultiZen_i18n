# Windows NSIS 安装验证草案

本目录提供 M4 Windows 安装验证入口，当前只支持原生 Windows x64。**本机不安装或启动 MultiZen；仅运行纯逻辑测试与不含安装操作的参数解析探针。** 真实安装必须经过入口的显式开关并处于一次性 GitHub-hosted Windows runner；普通 Windows、本机和 self-hosted runner 均拒绝。

## 输入和调用

由上层 runner 先通过 x64 配置正常生成 NSIS 及其 unpacked 载荷，始终 `--publish never`，再冻结 `candidate.json`。输入字段沿用已有 runner：sourceCommit、platformKey、executable、resourceDirectory、packageReceipt、runtimeVersion、entryProtocol、hostProtocolVersion，以及 executable、app.asar、runtime manifest、core、host、packaged SQLite 六项 SHA-256，另加 `updaterConfigSha256` 和绑定路径、版本、大小及配置摘要的 `nsisInstaller`。路径相对仓库。sourceCommit 必须同时等于当前 checkout HEAD 和 GITHUB_SHA。

仅在评审后的一次性 GitHub Windows job 中调用：

```text
python -B scripts/xray-cross-platform/m4/installation/windows/run-windows.py
  --candidate=scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64/candidate.json
  --node=<固定 Node 22.23.5 的绝对路径>/node.exe
  --output=scripts/xray-cross-platform/evidence/m4/product-ci/win32-x64/windows-installation/evidence.json
  --execute-hosted-install
```

以上为参数示意，实际 CI 应使用参数数组，不能复制成数条独立命令。输出必须是新的任务证据路径；输入安装包不能来自任意外部文件。本入口只消费该正常构建的原 NSIS；同时核验 source/entry receipt、输出位置、版本、配置和真实字节，不接受另行包装的替代文件。

## 构建、安装与验证

1. 检查 hosted 环境、原生架构、run ID、run attempt、workspace、精确源码提交、原始 package/entry receipt、完整候选目录清单及六项关键文件哈希。所有输入路径逐级拒绝 junction、reparse point、符号链接，候选文件拒绝 hardlink。
2. 检查 appId `com.multizen.desktop` 对应 builder 25.1.8 的 GUID `68ab3620-d415-5ac1-8ab6-cf75ca0d3558`。同时检查 HKCU、HKLM 和 32/64 视图的安装键及卸载键；空键也算已存在。再扫描同名卸载注册、已知安装位置、用户数据、快捷方式、updater 缓存和正在运行的 MultiZen。权限错误与无法观察一律拒绝，不能视为不存在。
3. 创建 `apps/desktop/release/xray-installation/windows/<UUID>/`。核验 `nsisInstaller` 与正常构建输出为同一文件，冻结 installer/config SHA 和完整 payload 清单。构建配置继承已提交的 GitHub provider，不能用 `publish:null` 丢失包内更新器配置。
4. `resources/elevate.exe` 和 `resources/app-update.yml` 已在正常 NSIS 构建阶段生成，并包含在冻结的源清单中。验证器只读检查 updater provider/repository/cache 名和原始字节；不重新包装、不关闭 `packElevateHelper`、不重建 SQLite、不在原包注入文件。
5. 再次检查无已有安装后，将 NSIS 安装至从未存在的 `MultiZen 安装 副本` 子目录。名称包含产品名，避免 assisted installer 的目录页逻辑再次追加 `MultiZen`。调用真实 Unicode `CreateProcessW`，固定 `lpApplicationName`，不经过 shell。命令行严格为 `<installer> /S /currentuser /D="<安装目录>"`，**`/D=` 位于末尾，值显式加引号**。原因是 builder 的 `multiUser.nsh` 会在 NSIS 内置解析后，用 `StdUtils.GetParameter "D"` 再覆盖安装目录；原生探针证明未加引号会在首空格截断，加引号后第二次解析才获得完整路径。不传 force-run 或 allusers。
6. 本入口的安装和 smoke 子进程先以 suspended 创建，加入独立 kill-on-close Windows Job 后才 resume。拒绝无法加入 Job 的场景。超时只结束该 Job，校验任务进程数归零，不按应用名结束进程。Job 保证控制器意外退出后其子进程也归本次任务清理。
7. 安装后先保存 `registryAfter` 原值（单值最多 4096 字符，截断则拒绝）及精确请求目标的文件系统诊断，再断言 HKCU InstallLocation、UninstallString、QuietUninstallString 全部绑定本次路径，拒绝新增 HKLM 注册。DisplayName 按已审计 builder 默认 `${productName} ${version}` 精确绑定当前 metadata，例如 `MultiZen 0.4.7`，并核验 `DisplayVersion`；不接受名称前缀或其他版本，也不修改 installer 显示名来配合校验。即使目录不符也会保留诊断，不搜索或接受其他安装目录。比较安装目录完整清单，除了 NSIS 的 `Uninstall MultiZen.exe` 和可选 `uninstallerIcon.ico`，必须与已冻结 producer payload 相同。所有 SQLite binding（包括嵌套副本）相对路径/hash 集合必须与原候选一致。
8. Windows 装饰器调用**未修改**的 `product-package-smoke.mjs`。产品子进程 PATH 只包含 Windows System32、Windows、Wbem、WindowsPowerShell 系统目录，并检查这些目录没有外部 Node。控制器 PATH 不变；清理大小写变体 Node 注入变量和 GitHub token。产品使用全新 UUID userData，关闭自动更新、engine bootstrap、遥测和 MCP。验证打包 Electron 33.4.11 / ABI 130、本地加密存储、loopback preflight、实际 executable/userData、正常退出与捕获进程身份停止。
9. 结束前再次核对源候选、installer、producer payload 和安装后目录。安装副本保留给后续矩阵。不会调用 uninstaller，不删除注册表、快捷方式或目录，不读写真实用户资料；安装的副作用由临时 runner 销毁清理。

## 证据与边界

成功状态为 `PASS_WINDOWS_NSIS_INSTALLATION`；失败为 `FAIL_WINDOWS_NSIS_INSTALLATION`，前置条件不满足为 `REFUSED_WINDOWS_NSIS_INSTALLATION`。失败退出码为 2。证据包括源候选 SHA、源码 SHA、完整清单 hash、全部 SQLite binding、NSIS hash、配置 hash、注册表前后状态、原始构建来源、安装/smoke 命令结果、Job 清理确认、系统 PATH、原始来源保持不变，以及安装副本 candidate 字段。

安装器非零退出时，可选诊断保存为 `install-nsis-crash.json`，并由 command 记录绑定其 SHA256。只在进程已结束且 Job 清理已确认后执行一次只读查询：固定 Application 日志、Application Error/1000 和 Windows Error Reporting/1001，时间限制为本 command UTC 区间前 1 秒至后 2 秒，最多读取 32 个候选、输出 8 条、查询超时 10 秒。1000 必须同时匹配精确 executable 路径与 owned PID；1001 必须关联已匹配 1000 的报告 GUID。只保留事件编号/时间、PID、公开版本、故障模块文件名、异常码、偏移及报告 GUID；不导出 Message/XML、账户、路径、附件或 dump。固定 PowerShell 源还通过早期冻结的 Python 模块绑定规范化 SHA。

诊断报告绑定 source/run/attempt 和 installer SHA，由现有 M4 JSON artifact 递归收集。查询无匹配、超时或不可用都保持原安装失败，绝不重试或修改安装命令、WER/注册表/系统保护。单次立即查询可能赶不上延迟写入的 WER 事件，因此无事件不能排除崩溃。`0xC0000005` 本身只说明访问冲突，不能据此断言原因或正常打包已修复问题。

这是一项真实的**临时 runner 内 fresh per-user NSIS 安装**，会在该 runner 创建 HKCU 注册、Start Menu/Desktop 快捷方式和 LOCALAPPDATA installer cache。单靠重定向 `/D` 不会把这些副作用变成纯解压，因此本机明确拒绝。hosted 环境变量是 CI 执行上下文约束，不是防恶意伪造的硬件证明；不能手动伪造这些变量在本机运行。

现有 NSIS 卸载旧版本逻辑可能覆盖已有应用，故任何已知安装或注册均拒绝。本次范围不证明任意磁盘位置没有无注册 portable 副本；依赖一次性 GitHub hosted image 的隔离范围。无法确认该范围就不执行。无任何升级、旧版卸载、回滚、Windows ARM 兼容、最低操作系统、Authenticode 信任或发布验收结论。

“没有外部 Node”只描述产品 PATH。Electron 自带 Node runtime 仍存在；这不是把嵌入式 Node 删除。此模块也不替代完整浏览器/VLESS/shared-instance 矩阵。后续手动安装器语义版本往返由独立的 [M6 入口](../../../m6/installer-compatibility/README.md) 验证，不放宽这里的首次安装门禁。

## 本地检查（安全子集）

```text
python -B scripts/xray-cross-platform/m4/installation/windows/test_windows.py
node --check scripts/xray-cross-platform/m4/installation/windows/smoke-system-path.mjs
```

上述测试使用临时普通文件、mock 注册表和纯函数；Windows 上另用 PowerShell 解释器验证完全模拟的事件源，函数覆盖 `Get-WinEvent`，不读取真实系统日志。覆盖 hosted gate、路径别名/重定向、NSIS `/D`、既有安装拒绝、注册读失败、完整 payload 与嵌套 SQLite 集合、哈希及源码绑定、环境变量过滤和诊断边界。**不执行 `run_owned`、CreateProcess、NSIS、产品、系统注册表或真实安装。** 逻辑测试通过不能记作安装通过。

## 原生参数解析证据

CI `47053421327` 已真实完成 Job-contained NSIS 构建和安装执行，退出码均为 0、子进程清理均确认，但后置精确目录断言失败，因此该次安装验收仍为失败。

`probe-nsis-arguments.py` 使用相同 NSIS `3.0.4.1`、resources `3.4.1` 和 StdUtils header/DLL，构建只在 `.onInit` 读取参数、写任务内文本并退出的小程序，没有 payload、注册表、快捷方式、目录安装或 MultiZen 启动操作。`native-parser-evidence.json` 记录真实内置 `$INSTDIR`、StdUtils 解析结果、相同覆盖逻辑后的最终值及工具哈希；未加引号负例被截断，quoted-value、quoted-argument 和生产 `nsis_command` 实际输出均保持完整中文空格路径，目标目录没有被创建。该探针明确区别于真实 NSIS 安装，修复后的完整安装和 smoke 仍须由下一轮 disposable CI 验证。
