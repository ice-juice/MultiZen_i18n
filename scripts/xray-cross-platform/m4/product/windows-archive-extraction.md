# Windows 档案解压与 Unicode 路径

CI `47053421327` 暴露 Git Bash GNU tar 把 `D:` 视作远端主机；固定系统 tar 后，`47057278265` 暴露英文 Windows 的 ANSI argv。Node 文件句柄 stdin 与 Unicode cwd 解决外部路径后，`47078653445` / `47086368096` 继续证明系统 tar 不能可靠解析内部 Unicode ZIP / PAX TGZ 名称。最终方案不依赖系统 tar、PATH、ACP 或 locale。

Windows ZIP 使用已有生产依赖 `yauzl 3.4.0` 的公开 reader API；TGZ 新增精确固定的 `tar 7.5.24`，仅使用公开 `Parser` 解析标准 gzip、tar 与 PAX。两者共用 Node `pipeline` 写入，等待文件流关闭后才返回。没有自制档案解析器。选择 tar 7.5.24 是因为它支持 Node >=18，且已在 Electron 33.4.11 内嵌 Node 20.18.3 实际加载与提取；最新 tar 8.1.0 要求 Node >=22，不能仅凭构建 Node 22 成功就使用它。tar 7.5.24 于 2026-11-26 发布，npm integrity 为 `sha512-to/OxuCk5DeVONcjjODT7aeoRq5NIPPlfPc0tNML+wLlnf6u5BcJz97Uukv3pT3jzorkFhUevylkAiBr+ZmV2w==`。

路径在创建目录前校验，拒绝穿越、绝对路径、Windows ADS/保留名称、符号链接、硬链接与特殊文件；输出使用独占创建，既有目录必须是真实目录。ZIP 等待每个 pipeline 与 archive close；中央目录解析失败也等待所拥有文件描述符的 close 回调。TGZ 由库解析，由本模块跟踪所有输出 pipeline 和 mkdir，在取消时中止输入并等待已开始的操作。没有依赖 tar Unpack 的错误 close 时序。输入大小与修改时间前后复核只声明元数据检查，不冒充内容 hash；下载流程原有 SHA-256 校验继续负责制品完整性。

五分钟 watchdog 保持引用，使卡住的 Promise 不会造成测试/工具悄悄以 0 退出。超时先取消已有 IO，五秒仍无法确认清理则返回 `cleanupConfirmed=false`，保留目标 lease。`ChromiumBootstrap.installVersion` 在下载/删除 partial 之前检查该 lease；未确认结束的操作不会被下一次重试覆盖。错误路径必须满足已创建输出流与已关闭输出流计数相同，且已关闭元数据句柄，才能报告清理已确认。

保留 `extract-zip/yauzl: 3.4.0` 定向 resolution 有真实剩余调用点：`CamoufoxBootstrap.ts` 的 ZIP 安装，以及 `ChromiumBootstrap.ts` 的 Linux ZIP fallback。`extract-zip 2.0.1` 私有 `yauzl 2.10.0` 的 destroy 不发 close，原始 64 KiB 输出冲突诊断会一直等待；仅在隔离诊断进程换为已有 yauzl 3.4.0 后，真实 API 正常拒绝并关闭。`evidence/zip-close-regression.json` 是依赖更新前的真实证据；`zip-stream-close-probe.mjs` 现在检查确切版本，拒绝在已更新树中把现代版本伪称旧版本或覆盖历史报告。没有全局覆盖其它 yauzl 消费者。

Yarn 4.5.0 用 `install --mode=update-lockfile` 更新锁，再以 `YARN_ENABLE_SCRIPTS=0`、`install --mode=skip-build` 更新依赖。保护证据在 `.runtime/dependency-tools/install-a72d94e3-11f3-4812-a561-8c2956cc91f8/workspace-native-guard.json`：36 个 native 文件前后不变，`changed: []`。`tar`、`yauzl` 均在主进程构建和引擎准备工具中显式 external，在 electron-builder extraMetadata 中列为生产依赖。

`windows-archive.test.mjs` 使用确定性的 Node ZIP-deflate/PAX-TGZ 小制品，保持内部/外部中文与空格，不使用系统 tar 创建 fixture。18 项测试包括依赖图、两格式逐字节成功验证、损坏/缺失输入、64 KiB 输出冲突、穿越/绝对路径/ADS、ZIP 符号链接和 TGZ 符号/硬链接拒绝；每个错误用例在相同输出目录立即真实重试。每项开始/完成均输出独立诊断，另有 20 秒测试进程 watchdog。

本地 Node 22.23.5 和私有 Electron 33.4.11 的 `ELECTRON_RUN_AS_NODE=1` / Node 20.18.3 各通过 18/18。两份报告为 `evidence/windows-archive-node22.json` 与 `evidence/windows-archive-node20.json`；兼容采集文件名仍为 `windows-system-tar.json`，但其内容明确两格式均无子进程。验证没有下载浏览器、启动 GUI/MultiZen、安装产品或修改系统 locale。英文 Windows runner 与完整产品集成仍须以后续 CI 为准。
