# macOS DMG / ZIP 目录安装验证

本目录复用 M4 的目录安装机制，并为 M5 Intel Mac 增加显式原生 `darwin-x64` 入口；仅接受 `darwin-arm64` 和 `darwin-x64`。它消费产品 runner 已冻结的 `candidate.json` 和同次打包的 OUTPUT，不修改生产代码、打包入口或原始 `.app`。本地只运行逻辑测试；实际挂载、复制及产品启动要求一次性 GitHub-hosted macOS runner。

## 调用接口

在仓库根目录、已有固定 Node `22.23.5` 的 CI 环境运行：

```text
python3 -B scripts/xray-cross-platform/m4/installation/run-macos.py \
  --candidate=<runner candidate.json> \
  --artifacts-directory=<本次 OUTPUT> \
  --output=scripts/xray-cross-platform/evidence/m4/product-ci/darwin-arm64/installation/evidence.json
```

输入候选须包含 runner 的 `sourceCommit`、`platformKey`、`executable`、`resourceDirectory`、`runtimeVersion`、`entryProtocol`、`hostProtocolVersion`，以及 executable、app.asar、runtime manifest、Xray core、Xray host 和 packaged SQLite 的六个 SHA-256 字段。路径相对仓库。其他候选字段透传到安装副本候选，以供后续浏览器矩阵绑定。

Intel Mac 调用相同入口，输入必须是 `platformKey=darwin-x64` 的独立原生候选，输出应使用 `.../darwin-x64/installation/evidence.json`。Python 的机器架构须为 `x86_64`，GitHub `RUNNER_ARCH` 须为 `X64`，Node 与实际打包 Electron 须为 `x64`；ARM64 对应 `arm64`/`ARM64`/`arm64`。拒绝架构混用、未知/universal 目标以及在 ARM64 runner 上把 Rosetta x64 进程当作 Intel 原生证据。

`sourceCommit` 必须同时等于 `GITHUB_SHA` 和当前 checkout HEAD，平台须与当前原生宿主一致。OUTPUT 必须直接包含原始 `.app` 所属 unpacked 子目录，以及且仅有与目标匹配的 `MultiZen-mac-<arm64或x64>.dmg` 和 `.zip` 两个安装档案。允许当前 builder 的固定配置、更新元数据和对应 blockmap；不接受额外架构档案。验证器记录两个档案的 SHA-256，结束时再核对源候选、原始 `.app` 和档案。

## 验证步骤与产物

1. 核对原始 executable / app.asar / Xray / SQLite 的精确哈希、Xray schema 2 的 platformKey/源码提交/协议契约及原始应用签名结构。两种架构执行相同完整校验，不重签名、不改 manifest、不放宽只读与原生约束；报告记录 Python 机器架构和 runner 架构。
2. DMG 先运行 `hdiutil verify`；在 UUID 任务目录中只读挂载，核对 attach plist 和当前 `hdiutil info` 中的 image/device/mount 身份。仅允许镜像根部 `Applications -> /Applications` 链接；复制对象始终是实际 `MultiZen.app`，不会复制该链接。
3. ZIP 在 `ditto -x -k` 前审计所有名称、本地/中央目录名称与标志、数据边界/descriptor、文件类型和符号链接。拒绝绝对路径、路径穿越、重复/大小写/Unicode 别名、未列入中央目录的本地条目、设备/FIFO、ZIP 加密和危险扩展元数据。允许相对的 framework 链接，支持省略显式目录条目的 ZIP；拒绝循环、悬空、越界链接及文件/链接作为解包条目的祖先。AppleDouble 元数据仅限此应用。
4. `ditto` 生成 `apps/desktop/release/xray-installation/<UUID>/DMG 安装 副本/MultiZen.app` 和 `ZIP 安装 副本/MultiZen.app`。路径包含空格和中文。比较目录、普通文件大小/内容 SHA-256、符号链接目标与执行位的完整清单。
5. 只移除安装副本中普通文件/目录的写入位，保留执行位，不遍历或 chmod 符号链接。再次核对清单，运行 `codesign --verify --deep --strict`。
6. 每份副本各调用一次现有 `product-package-smoke.mjs`。装饰器只替换这次产品进程的 PATH 为 `/usr/bin:/bin:/usr/sbin:/sbin`，并确认这些目录没有 Node；测试控制器仍由绝对路径的固定 Node 启动，保留自身 PATH。现有 smoke 使用独立 UUID 用户数据，验证实际 Electron `33.4.11` / ABI `130`、本地加密存储、loopback preflight 和正常退出。
7. 最后再次核对副本、原始应用全部权限位和输入档案，验证原始应用签名。挂载释放在 `finally` 中执行；仅当 image/device/mount 身份仍完全相符时卸载本次附加的设备，禁止强制卸载。身份不明时报告失败，不卸载未知卷。

所有外部命令有时间上限，输出先写入临时文件，只保留 stdout/stderr 各 250 KB 的日志尾部，plist 限制为 2 MiB。控制器在独立 POSIX 进程组中运行。Playwright 会另建 Electron 进程组，因此装饰器在直接 spawn 时额外保存产品 PID、原生 host 观察到的启动身份和 PGID，并绑定本次随机 launch token、控制器 PID 和精确 executable；挂起在 spawn 窗口也会标记为未完成身份捕获。Python 在正常和失败路径均核验该身份，必要时只对相符的产品组依次发送 TERM/KILL 并有界等待。身份变化或进程组不能证明已退出时，证据明确报告 cleanup 失败；任何强制回收也不能获得成功验收。

成功输出 `PASS_MAC_DIRECTORY_INSTALLATION`，退出码为 `0`；拒绝执行或失败返回 `2`。输出目录另含：

- `dmg-candidate.json`、`zip-candidate.json`：安装副本的仓库相对 executable / resourceDirectory 路径，原始候选绑定字段、档案哈希、清单哈希和只读策略。
- `dmg-smoke.json`、`zip-smoke.json`：未修改的现有产品 smoke 报告。
- `dmg-environment.json`、`zip-environment.json`：产品 PATH、嵌入式 Node、Electron / ABI 和控制器 PATH 不变的证据。
- `dmg-process.json`、`zip-process.json`：本次精确产品 spawn 的进程身份；总证据的对应命令记录包含正常退出或有界回收结果。
- 各项命令日志；总证据包含脚本及现有 smoke 的 SHA-256、命令结果、源应用完整性和卸载状态。

安装副本保留给父 runner 的后续普通/共享浏览器矩阵。此模块自身不运行那些矩阵，也不替代其独立验收。

## 本地纯逻辑检查

```text
python -B scripts/xray-cross-platform/m4/installation/test_installation.py
node --check scripts/xray-cross-platform/m4/installation/smoke-system-path.mjs
```

测试仅构造临时 ZIP / 普通文件、调用纯路径和清单函数，并模拟挂载及进程查询/信号结果。没有真实 `hdiutil`、`ditto`、`codesign`、进程信号、应用启动、系统安装或权限修改。Windows 无创建符号链接权限时，只跳过真实文件系统符号链接逃逸用例；ZIP 中的符号链接测试仍执行。通过这些测试只代表逻辑检查通过，原生安装验收须以 CI 实际证据为准。

## 验收边界

这是 **DMG/ZIP 到任务目录的安装副本及冷启动验证**。不会写入 `/Applications`，不会移除 quarantine，不声明 Gatekeeper、Developer ID、公证、最低 macOS 版本、升级或回滚已通过。`codesign --verify` 证明签名结构完整，不证明发行者信任。本次 x64 入口扩展不降低最低 OS、不修改发布支持范围；必须在原生 Intel runner 上完成独立候选的实际 DMG/ZIP 安装和 smoke 后才有 x64 安装证据，既有 ARM64 报告不能替代它。此 macOS 模块也不涵盖 Windows NSIS 或 Linux AppImage。
