# M0 平台、工具链与系统加密探针

本目录只做 M0。探针不创建 BrowserWindow，不打开用户浏览器环境，不重建主工作区原生模块；只在独立 userData 中对随机 synthetic 字符串做真实 Electron safeStorage 往返。不会把密文或明文写入证据。

## 当前证据

- Windows 11 x64（10.0.22631）：Electron 33.4.11 / 内嵌 Node 20.18.3 / ABI 130 的真实 safeStorage 往返通过；已有 better-sqlite3 11.10.0 加载并执行内存 SQL 通过。
- 构建 Node：全局 nvmd 选择 22.23.5 但未安装。`acquire-node.py` 已从官方分发取得精确版本、校验官方 SHASUMS256.txt 并实际执行成功，保存在任务 `.runtime`，未改全局配置。
- 现有 WSL kiri：Alpine 3.24.3 / musl / x86_64，以 root 运行。虽有 WSLg X11 socket，但无 glibc 加载器、Electron、Node、DBus 会话或密钥服务。这个本地环境的 Linux safeStorage 仍为 NOT_RUN，不能代验 glibc 桌面产品；下表中的 Linux 结果来自独立原生 CI。
- 本地没有 macOS/原生 Linux ARM64；第三轮 CI 已实际分配这两类原生 runner，系统加密与 SQLite 加载步骤均成功。结果不是从 Windows 或 WSL 外推。

### 第三轮原生 CI 的范围

候选为 `f7da77d2ad9880e5ff507a269db819219516a3f9624381c22ee835a024e73efa`，GitHub run [46989641032](https://github.com/ice-juice/MultiZen_i18n/actions/runs/46989641032)，attempt 1。本次更新读取了完整 jobs API、artifact 列表，并从该精确提交读取 workflow 和平台探针源码核对调用参数、返回条件及门禁；没有重跑测试。

| 平台与实际 runner | 系统加密 / SQLite | 同次候选的其他门禁 | job |
| --- | --- | --- | --- |
| Linux x64 / ubuntu-22.04 | 真实 secret-service 往返与 Electron 内 SQLite 加载步骤成功 | 资产、进程监管、精确 sandbox helper 配置、原生门禁全部成功 | [143852796677](https://github.com/ice-juice/MultiZen_i18n/actions/runs/46989641032/job/143852796677) |
| Linux arm64 / ubuntu-24.04-arm | 真实 secret-service 往返与 Electron 内 SQLite 加载步骤成功 | 资产、进程监管、精确 sandbox helper 配置、原生门禁全部成功 | [143852796713](https://github.com/ice-juice/MultiZen_i18n/actions/runs/46989641032/job/143852796713) |
| macOS x64 / macos-15-intel | 真实系统加密与 Electron 内 SQLite 加载步骤成功 | 签名实验成功；进程监管失败，原生门禁失败 | [143852796649](https://github.com/ice-juice/MultiZen_i18n/actions/runs/46989641032/job/143852796649) |
| macOS arm64 / macos-15 | 原生机器身份断言、Electron/SQLite 准备及真实系统加密步骤成功 | 资产步骤失败，进程监管和签名均跳过，原生门禁失败 | [143852796441](https://github.com/ice-juice/MultiZen_i18n/actions/runs/46989641032/job/143852796441) |

这里的存储/ABI成功依据具体执行步骤，而不是整项 job 的颜色：workflow 明确传入 `--with-sqlite` 和 `--sqlite-module`；当前候选 `safe-storage.cjs` 在系统加密不可用、Linux basic_text、往返错误或 SQLite 加载/SQL失败时返回非成功状态，runner 也返回非零。因此这些步骤成功只支持该候选的对应检查。Linux 原生门禁还明确核对进程平台/架构、Electron 33.4.11、ABI 130、脚本摘要和私有会话条件。

本次评估尚未读取各下载 artifact 中原始 storage.json 字段，不列举未读到的实际 backend 名称；macOS 的整体门禁失败也不能据此推断所有独立门禁断言通过。API、候选源码 hash、精确步骤、job/artifact ID 和范围记录见 [CI 平台评审证据](../../evidence/m0/platform-acceptance/ci-run-46989641032-platform-review.json) 与 [assessment.json](../../evidence/m0/platform-acceptance/assessment.json)。

同次 Windows [job 143852796745](https://github.com/ice-juice/MultiZen_i18n/actions/runs/46989641032/job/143852796745) 通过的是资产和 Job Object 基线，未运行该 CI 的加密/SQLite步骤；前述本机 Windows 证据仍单独保留。**M0 整体尚未完成，完整应用、AppImage、浏览器路由、安装和最低系统版本仍未由本工作包验收。**

原始机器 UTC 时间与会话日期可能相差一天，报告保留真实时钟，禁止重写成计划日期。

## 最小 CI 依赖准备

各 runner 使用本机架构的 Node **22.23.5**，如 `actions/setup-node` 的 `node-version: 22.23.5`。仓库根 `.nvmdrc` 不应替代 CI 的实际版本检查。运行：

```sh
python3 scripts/xray-cross-platform/m0/platform-acceptance/prepare-ci-runtime.py \
  --output scripts/xray-cross-platform/evidence/m0/platform-acceptance/ci-runtime.json
```

这只在本目录 `.runtime/ci-electron-33.4.11/` 安装固定 Electron；再次执行使用已生成 lock 的 `npm ci`。不会执行仓库根安装，也不改当前应用依赖。报告保留生成 lock 与可执行文件的 SHA-256。首次安装允许从 npm/Electron 官方分发下载依赖。

相对可执行路径见 `ci-runtime.json.relativeExecutable`。典型路径如下，最终以 `path.txt` 和准备报告为准：

| runner | Electron 路径（相对此目录） |
| --- | --- |
| macOS arm64/x64 | `.runtime/ci-electron-33.4.11/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron` |
| Linux x64/arm64 | `.runtime/ci-electron-33.4.11/node_modules/electron/dist/electron` |
| Windows x64 | `.runtime/ci-electron-33.4.11/node_modules/electron/dist/electron.exe` |

缺匹配 Electron ABI 的 SQLite 构建时，`nativeSqlite.result` 明确为 NOT_RUN；不安装 Node ABI 的 SQLite 冒充 Electron ABI 验证。后续可把独立构建的模块通过 `--sqlite-module <module-directory>` 交给 runner，执行 `SELECT 41 + 1` 的内存数据库检查。

CI 建议在首次准备时加 `--with-sqlite`。这会固定安装 better-sqlite3 11.10.0 和 @electron/rebuild 3.7.2，跳过所有 npm 安装脚本，再单独执行 Electron 下载和指定模块的 Electron 33.4.11 ABI 重建。默认源码回退编译需要本平台 C/C++ 工具链；Ubuntu runner 补 `build-essential python3`，macOS 使用 Xcode CLI 工具。准备成功只记 PREPARED_NOT_RUNTIME_VERIFIED，必须在随后的 runner 传入 `--sqlite-module scripts/xray-cross-platform/m0/platform-acceptance/.runtime/ci-electron-33.4.11/node_modules/better-sqlite3` 才能证明 ABI 加载通过。不同准备模式不得复用同一 `.runtime` 目录里的不匹配 manifest。

准备脚本为 npm/Git 子进程设置一次性的 GitHub SSH→HTTPS URL 重写，使 @electron/rebuild 的固定 node-gyp commit 通过公开 HTTPS 获取，无需 CI SSH 凭据，不更改全局或仓库 Git 配置。下载/安装/重建分阶段保存日志；阶段失败写明确 phase，超时只终止本阶段刚创建的进程树。最终依赖 lock 摘要进入证据。

## macOS / Windows

以 macOS 为例：

```sh
python3 scripts/xray-cross-platform/m0/platform-acceptance/run-safe-storage.py \
  --electron scripts/xray-cross-platform/m0/platform-acceptance/.runtime/ci-electron-33.4.11/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron \
  --output scripts/xray-cross-platform/evidence/m0/platform-acceptance/macos-storage.json
```

macOS probe 使用 CI runner 的临时系统账号 Keychain。没有调用 `security unlock-keychain`、修改默认 keychain 或访问已有用户凭据。若 Keychain 不可用/弹出无法响应的访问请求，超时或失败必须保留，不能改成明文模式。arm64 与 Intel runner 分别执行并核对报告的 `arch`。

Windows 将可执行参数换为 `.exe` 并使用 `python`。需验证既有匹配原生模块时显式传 `--sqlite-module`；现有 Windows 证据即使用此方式，只读加载模块。

## Ubuntu 24.04 x64 / ARM64

在临时 CI runner 安装桌面探针依赖（同一命令可由包管理器选择本机架构）：

```sh
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  xvfb xauth dbus-x11 gnome-keyring libglib2.0-bin libsecret-1-0 \
  libgtk-3-0t64 libnss3 libasound2t64 libgbm1
```

这些是 Ubuntu 24.04 包名；Ubuntu 22.04 应使用 `libgtk-3-0` 和 `libasound2`，不能盲目共用 t64 名称。依赖仅安装于授权的临时 CI runner，不用于修改用户现有 WSL。

然后以 runner 普通用户执行，不能 sudo 运行 Electron：

若临时 runner 的 Chromium 启动报告 SUID helper 配置错误，在准备 Electron 完成后增加以下 **仅 CI 环境准备**步骤（不要在用户 WSL 或安装目录执行）：

```sh
python3 scripts/xray-cross-platform/m0/platform-acceptance/test-sandbox-path-guards.py
python3 scripts/xray-cross-platform/m0/platform-acceptance/configure-linux-sandbox.py \
  --runtime-report scripts/xray-cross-platform/evidence/ci/linux-arm64/electron-runtime.json \
  --output scripts/xray-cross-platform/evidence/ci/linux-arm64/sandbox-helper.json
```

路径中的平台键由 workflow 的实际 matrix 平台提供。脚本只接受 GitHub 托管的 Linux 普通用户 runner（`GITHUB_ACTIONS=true`、`RUNNER_OS=Linux`、`RUNNER_ENVIRONMENT=github-hosted` 和匹配的 `GITHUB_WORKSPACE`）。准备报告固定到 Electron 33.4.11 和本架构；helper 及所有祖先必须位于本探针私有 runtime、无符号链接，helper 为单硬链接普通文件，ELF 架构、Electron 和 helper 摘要全部匹配。

随后仅用一次 `sudo -n /usr/bin/python3` 打开 `chrome-sandbox` 的 `O_NOFOLLOW` 文件描述符，重新检查 inode/device/字节摘要后，对这一 FD 执行 `fchown(0,0)` 和 `fchmod(04755)`。不会遍历修改目录，不改 userns/sysctl，不使用 no-sandbox。报告记录修改前后的 hash/uid/gid/mode 与 CI 身份；只有内容不变且最终 root:root/4755 才通过。后续真实加密/ABI探针仍必须通过。

这是 M0 临时 CI 下载版 Electron 的运行环境配置，**不代表 AppImage 安装、用户机器的沙箱配置或完整产品发行已验收**。完整产品须在 M4/M5 独立解决其安装与运行条件。

```sh
python3 scripts/xray-cross-platform/m0/platform-acceptance/run-linux-ci.py \
  --electron scripts/xray-cross-platform/m0/platform-acceptance/.runtime/ci-electron-33.4.11/node_modules/electron/dist/electron \
  --output scripts/xray-cross-platform/evidence/m0/platform-acceptance/linux-storage.json
```

wrapper 创建独立 Xvfb、`dbus-run-session` 和任务 XDG 数据目录，使用随机 synthetic 密码启动 `gnome-keyring-daemon --foreground --unlock --components=secrets`。它先验证 `org.freedesktop.secrets` 已注册，再启动 Electron；自动选择 GNOME 桌面后端，**不传强制 password-store、不调用 setUsePlainTextEncryption、不接受 basic_text、不使用 no-sandbox**。结束仅关闭自己启动的 keyring/session 进程，不扫描或终止用户守护进程。

成功必须同时包含：`safeStorage.available=true`、后端不为 `basic_text`、roundTrip=true、`linuxHarness.secretServiceOwnerConfirmed=true`。stdout 有消息不等于通过，应上传 JSON 和在失败时保留本任务 `.runtime` 日志（不含 synthetic 密码，但上传前仍应审查）。

## 判定与门禁

- `PASS` 表示这一台机器、这一可执行文件的所测能力通过；不是完整产品或全部平台通过。
- `BLOCKED` 表示系统条件或运行前置不满足；`NOT_RUN` 表示某个项目未执行；它们都不能计入 PASS 数量。
- `FAIL` 表示实际执行的能力或模块检查失败。
- 主 runner 退出 0 为所测 safeStorage 通过，2 为未满足；缺 SQLite 时只显示其 NOT_RUN，不扩大 storage 的成功范围。
- M0 整体还需其他工作包的进程监管、签名顺序和官方资产证据。M1–M6 必须由根代理汇总并更新方案后推进。

已确认的方案调整：WSL 的 Linux 内核探针与 glibc 桌面验收分开；Node 构建 ABI 127 与 Electron ABI 130 分开；当前 Windows 实际系统为 Windows 11 build 22631，不能使用过时注册表产品名标成 Windows 10；macOS 官方 core 的 Mach-O 头最低为 13.0.0，完整应用最低版本仍需两种浏览器与原生模块验收。
