# M5 Linux unpacked product validation

首轮原生产品验证已执行但尚未通过，见 [47086368145 评审](review-47086368145.md)。两架构的构建、实际加密存储/SQLite、启动、组件、进程故障和负向包矩阵记录为通过，但 smoke/fault/negative 的历史 Playwright 启动未显式指定 Linux `chromiumSandbox:true`，不能据此证明没有注入 `--no-sandbox`；历史最终结果保持 FAIL。Ubuntu 22.04 x64 实际完成了非特权 user namespace 创建/退出。浏览器矩阵在准备阶段发现两份官方 CloakBrowser 档案均未分发 SUID helper，后续合同已区分原版资产缺省与文件损坏，仍需完整原生浏览器及 scoped AppArmor 生命周期实证。不能把已有前提或 sysctl 观察替代完整原生验收。

后续原生运行 [47098603985](review-47098603985.md) 已通过官方 helper 缺省合同，但 x64 浏览器内容进程沙箱观察和 ARM64 策略生命周期仍失败。相应修复已准备，历史结果保持 FAIL。

独立 `.github/workflows/xray-linux-product.yml` 使用与 M0 相同的两个原生 runner。只有该明确的 GitHub-hosted 临时 job 安装系统依赖、配置精确 SUID helper，并在 ARM64 普通/共享矩阵的单轮缓存中管理 AppArmor profile；本机逻辑检查不执行这些动作。新入口在完整 unpacked 门禁通过后，顺序执行同一次打包产物的 [AppImage 挂载 smoke](installation/README.md)，并将该阶段和清理证据纳入外层门禁。该阶段尚待原生运行；完整 mounted 双浏览器验收仍是未完成项。

共享 runner 的入口为 `validate(prepared_runtime_report=None, lifecycle=None)`。`PRODUCT_PHASE=m4` 保留 Mac/Windows 默认路径；真实 Linux 只接受 `PRODUCT_PHASE=m5` 和固定 `LinuxLifecycle`。M5 复用原普通 22 项、共享 9 项、组件 7 项、ready fault 4 项、包拒绝 6 项加 baseline，以及原有源代码、候选哈希、加密存储、ABI、进程身份/端口回收和 fail-closed 门禁，没有复制或缩减一套验证器。

顺序固定：

1. `run-linux-ci.py record` 记录原生 Node 22.23.5、Git commit 和完整源文件快照，随后按锁文件安装工作区依赖。
2. `prepare` 运行当轮只读 capabilities 与 sandbox preflight。x64 以新 namespace inode、UID/GID 单用户映射及退出证据证明 `unshare --user --map-root-user` 可用；ARM64 只接受同 run/commit 的 scoped AppArmor 前提。
3. M0 私有 Electron 33.4.11 / ABI 130 SQLite **只准备一次**，配置该官方 helper 为 root:root 4755，生成 `prepared-runtime.json`。工具链、source、lock、binary/SQLite/helper 摘要和身份在 validate 前重新核验，复用入口不重新执行 npm 或覆盖已配置 helper。
4. `session` 创建一套任务专用 Xvfb、D-Bus、XDG keyring。HOME 保持原义；随机临时 keyring 密码只经 stdin。先执行真实 safeStorage 非 `basic_text` 往返与 ABI SQLite 查询，再在同会话运行完整共享 validator。GitHub 引擎 token 只经 stdin 到内部 validator，并由共享边界仅交给 fresh engine 下载子进程。
5. 实际 unpacked 包及每份负向 package 副本仍必须验证并配置精确官方 Electron helper 为 root:root 4755。每轮 browser engine copy + seal 后完整核对 Chromium 源/副本清单：声明分发 helper 时要求实际存在、摘要相同并配置精确 helper；官方原版清单及两份实物树明确均未分发时，仅输出 `VERIFIED_CHROMIUM_USERNS_INPUTS`（不配置 SUID，`sandboxRuntimeVerified=false`），绑定同 run 的实际 userns preflight。x64 仍需真实 namespace 实证，ARM64 必须先获得准确 canonical AppArmor lease 后才能 launch，再验证主进程 attach 与内容进程沙箱。不会用外来 Electron helper 替代 CloakBrowser；声明后丢失、额外 helper/别名、清单差异或来源未验证均拒绝。浏览器退出后才释放本轮 profile，完整门禁还会再次核对原版 Chromium 树与清单。
6. 在真实已保存 PID/start 上观察主进程 argv、实际 executable inode/SHA 和内核状态。内容进程通过有界枚举该进程树的所有线程 `task/*/children` 找到，并复核 PPID/UID/启动身份。两个引擎都要求实际内容进程 Seccomp filter 与 NoNewPrivs；Chromium 还要求内容进程 user/pid namespace 与 broker 分离。Firefox namespace 状态如实记录，不把未观察到的分离声称为已通过。

每次 Linux Playwright Electron 启动都显式设置 `chromiumSandbox:true`，先保存 application handle 与 PID/start，再采集有界的原始 `ChildProcess.spawnargs`（完整规范化数组及原始/规范化 SHA）和独立限时的 Electron `app.commandLine.hasSwitch`。两条证据均拒绝固定六个禁用沙箱开关并绑定同一进程；smoke 1 次、普通矩阵含重启 2 次、共享矩阵 1 次、fault 2 次、负向包含 baseline 7 次全部必需。后启动 `/proc` 仅为补充，不可替代原始启动证据。Mac/Windows 不设置该 Linux 选项，生产 UI 既有 sandbox 偏好不改变。

既有应用 UI `BrowserWindow.webPreferences.sandbox=false` 保留并显式记录；它不是这里接受的 engine content sandbox 证据。测试不得给应用主进程或浏览器注入 `--no-sandbox`、禁用沙箱环境变量或 `basic_text` 退化，任一失败不能获得完整通过。

最终结果是 `evidence/m5/product-ci/<platform>/m5-gate.json`，状态 `PASS_M5_LINUX_UNPACKED_PRODUCT` 需要中途共享 `gate.json` 的全部门禁通过、同一 candidate/run/source，以及私有 keyring 和外层 desktop launcher 正常结束。报告包含 `sourceCommit`、`platformKey`、`runId`、`runAttempt`、检查项及下层报告 SHA。只看中途 `gate.json` 不能代表完整 M5 结果。

本地可运行 `linux/test_product.py`、`linux/test_shared_runner.py`、已有 guard 测试与 `node --test linux/engine-checkpoint.test.mjs`；这些只使用逻辑/小型任务文件与模拟消息流，不运行 Linux 系统设置。Python AST、Node 语法和 YAML 语法检查不代替原生运行，也不代替 GitHub Actions 对表达式 context 的服务端校验。
