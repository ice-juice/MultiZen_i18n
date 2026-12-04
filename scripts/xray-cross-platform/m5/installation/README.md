# AppImage 原生挂载、冷启动与双浏览器矩阵

当前实现已接入 `xray-linux-product.yml` 和 `m5/run-linux-ci.py`，提供 `smoke` 和显式 `dual-browser` 两种模式。原生 run `47127925270` 已证明两架构完整 unpacked 矩阵通过；x64 的真实挂载/AppRun smoke 两项通过，但普通卸载失败；ARM64 在策略创建前因 FUSE owner 身份读取失败。六 ID/FIFO keepalive 修正已独立发布，待新原生结果；本轮双矩阵扩展仍只有本地逻辑/语法证据，**mounted 双浏览器完整验收尚未完成**。只有同轮原始矩阵、策略、挂载及外层私有会话的完整证据通过，聚合报告才允许 `appImageDualBrowserAcceptance=true`；`appImageAcceptance=false` 与 UI renderer 未验收范围保持独立。

## 已确定的生产行为

固定 electron-builder 25.1.8 的真实 `.desktop` 生成器，在省略、空数组或空字符串参数时都会回退到 `Exec=AppRun --no-sandbox %U`。现有配置使用标准参数分隔符 `--`，真实生成结果为 `Exec=AppRun -- %U`，URL 占位符只出现一次。这两项实际 builder 单元验证已经通过。

AppRun 自身不解析 `.desktop`；它保留 argv，并通过 EXIT trap 执行挂载目录中的产品。因此验证器按桌面入口的实际参数启动已审核的 AppRun，检查 URL 一次性传入、真实挂载 executable/resources、可见本地 UI、SQLite ABI、safeStorage 非 basic_text backend、Xray core version 与进程身份。产品当前没有 URL/deep-link handler，因此不宣称受控 URL 会被打开为网页。

具体调用入口是固定 Playwright 1.60.0 `lib/coreBundle.js` 的服务端 `Electron.launch`：Linux 且 `options.chromiumSandbox` 为 falsy 时，它会对 electronArguments 执行 `unshift("--no-sandbox")`；客户端仅转发选项，没有默认 true。这不是根据 Chromium browserType 的行为推断。mounted 包装器明确传入 `chromiumSandbox: true`，复用共享 `captureLinuxElectronLaunch` / `assertLinuxElectronLaunch`，保存有界 `ChildProcess.spawnargs` 及摘要，并独立查询 Electron `app.commandLine.hasSwitch` 的固定六项开关。历史 negative 的事后 `/proc` flags=[] 连必加的调试参数也未显示，不能作为原始启动参数完整证明；这里的 `/proc` 仅补充记录。Linux CI 的 `test_electron_launch.mjs` 调用真实库参数构造路径并在 OS spawn 前拦截，验证默认注入与显式启用的差异，完全不启动进程。

既有产品窗口的 `sandbox:false` / ESM preload 不在本任务中改造，报告逐项记录实际 renderer preference；没有把“未传全局禁用参数”等同于 renderer 全部受沙箱保护。

## 输入和执行边界

只接受 Ubuntu 22.04 x64 / Ubuntu 24.04 ARM64 的原生 GitHub hosted M5 job。必须以普通 runner 用户运行，`PRODUCT_PHASE=m5`、`PRODUCT_PLATFORM`、runner 架构、`GITHUB_SHA`、真实 HEAD 与 candidate sourceCommit 全部一致。Windows、root、非 hosted 或错误发行版在任何原生命令前拒绝。

一次正常统一 `package` 入口产生 AppImage 和 unpacked candidate。验证器消费该 candidate、同输出目录唯一 AppImage，以及统一入口和资源 receipt；不追加第二次打包，不使用 `--appimage-extract`，不扩展 Windows repackage 绕过入口。

CI 顺序固定为：现有普通/共享矩阵及所有 unpacked 门禁完整通过 → 核实两轮 canonical policy 的 worker/cleanup receipt → `ci-stage.py` 在同一 `XRAY_M5_SESSION_ID`、DISPLAY、D-Bus/keyring 会话中执行真实挂载 smoke → 按请求模式在同一只读中文路径挂载内执行普通 22 项及共享 9 项 → 全部 owned controller、产品、policy、mount 收尾 → 外层私有会话关闭 → `m5-gate.json` 聚合原 gate、stage、candidate、源码和 session 的摘要。AppImage 阶段保留原 shared COMMANDS/PHASES 计数及全部 unpacked 前置门禁。

直接 CLI/env 未选择模式时仍为 `smoke`；`--dual-browser --engine-cache <本次已封存源cache>` 才启动额外矩阵。原生 workflow 的 dispatch 默认及 push 选择 `dual-browser`，也可明确选 `smoke`。`budgets.py` 统一约束：smoke stage/session/job 原限额为 420 秒/4200 秒/95 分钟；双矩阵增加 `2×(900+120)+90+70=2200` 秒，得到 2620 秒/6400 秒/132 分钟。每轮 900 秒测试和 120 秒清理，coordinator 启动 90 秒、最终回执与退出合计 70 秒；不会通过逐条消息重置结束期限。

workflow 只在明确的 hosted job 中安装 Ubuntu 22.04 的 `libfuse2` 或 Ubuntu 24.04 的 `libfuse2t64`，以及 `fuse3` 卸载工具，使用 `apt --no-remove` 避免隐含移除既有包，并检查 `/dev/fuse` 是普通 runner 可读写的字符设备。缺失真实 FUSE 能力直接失败，不切换到解包或降低系统设置。

在已准备好的私有 Xvfb / D-Bus / keyring 会话中，从仓库根目录执行：

```sh
python3 scripts/xray-cross-platform/m5/installation/run-appimage.py \
  --candidate <同一次正常打包产生的candidate.json> \
  --node <固定Node22.23.5的绝对路径> \
  --output scripts/xray-cross-platform/evidence/<本次唯一目录>/appimage-installation.json
```

Ubuntu 24.04 ARM64 若系统启用了 restricted userns，只有显式传入 `--apply-scoped-policy` 才能申请下述精确路径策略。所需 FUSE、Xvfb、D-Bus、keyring 和 sudo 权限由 native job 的已审查前置步骤提供；验证器不安装依赖，不修改 HOME，不降低系统 sysctl。

## 挂载与策略所有权

AppImage 复制到任务 UUID 下的中文空格路径；用该 UUID 下的 `挂载 路径` 作为 `TMPDIR`，执行实际 runtime `--appimage-mount`。只接受该目录中新出现的 `.mount_*` FUSE mount，并绑定 mount ID/source/device、RO/nosuid/nodev flags、镜像字节 hash/inode、controller PID/start 与 runtime 进程身份。逐文件比较 unpacked 与 mounted payload、架构、manifest、关键二进制、AppRun 和桌面入口。

固定 app-builder 的 `mksquashfs -all-root` 会让挂载 payload 归 root 所有。Chromium 130 优先选择相邻 chrome-sandbox；当前镜像包含它，所以 `CHROME_DEVEL_SANDBOX` 不能作为有效替代。验证器使用 user namespace 路径；restricted userns 时添加单个精确挂载 Electron 路径的 AppArmor `userns,` profile，名称含任务 UUID，路径带引号且不含通配符。

`mounted-policy.py` 复用 `m5/linux/apparmor-policy.py` 的严格 PolicyLease 和同一个 canonical flock。拿锁后还须确认 canonical Cloak profile 的文件与 live kernel profile 均不存在，才创建本次 mounted profile。sudo root interpreter 只执行父进程传入的冻结源码，不从可变 workspace import；读取 FUSE 文件使用受控只读子进程永久设置 mount owner 的六个 UID/GID，root 父进程始终保持原身份。现有 profile、文件 inode/hash 或内核 attach/hash/revision 不匹配均保留现场并失败。完整 root worker JSONL、PID/start、stderr 单独保存，startup 失败也保留最终 cleanup receipt；不能用 pure fake 内核数据推断真实 securityfs attach 的格式。

legacy smoke 的单 profile 模式继续禁止嵌套变更。双矩阵采用单独的 `matrix-policy.py` root coordinator，同一 canonical flock 下用内部 `ProfileSpec` 和 `RevisionLedger` 执行固定六步：add E、add C1、remove C1、add C2、remove C2、remove E。E 精确绑定本次 mounted Electron，C1/C2 使用两轮全新 UUID 缓存的 canonical Cloak 路径。每次 mutation 恰推进一个 namespace revision；全部仍 active 的 file/kernel/compiled identity 必须保持。账本以连续序号、前项 SHA 和完整状态绑定，由外层重放；外部 revision、未知 load outcome、现存 profile 或活进程都失败。无策略需求的 x64 路线不启动 root coordinator，明确记录零 mutation。

`matrix-controller.py` 复用原 `test-network-app.mjs`、`app_report_gate()` 和 `LinuxLifecycle.validate_matrix()`；不复制普通/共享业务测试。`matrix-session.mjs` 只适配已绑定 AppRun 启动、真实 mounted 主程序身份及 checkpoint 通道。继承 socketpair 仅服务当前保存的 harness，固定 token/seq、消息大小与期限；标记在读取后删除，不传给产品子进程。每轮仍由原 harness copy/seal 新缓存、核原 helper/absence 合同、观察两 engine 的 main/content sandbox，普通两次加共享一次 Electron launch 均保留原始 spawnargs 和独立 CommandLine 六开关检查。

## 收尾与协议

共享 NativeOps 现将固定策略文本编译为单个 SD profile，以同一编译字节执行 binary add-only load。mounted worker 保留编译证明、加载前与加载后的内核快照；外层 gate 要求 `sourceTextSha256` 等于创建文件的 SHA、编译证明与 active receipt 相同、内核 profile SHA 等于按内核算法计算的编译期 SHA、after-load 等于 active kernel identity，且 load/unload 各只推进一个 revision。`attach=<unknown>` 只有在这些绑定全部成立时可接受；已知不同路径或错误哈希仍拒绝并保留未知状态。此合同的纯逻辑回归通过，不代表下一轮原生加载已经通过。

smoke 收尾先停止其拥有的 harness，随后按保存的产品 PID/start/group 清理产品，再关闭策略。任一步失败都保留其它收尾步骤及原始错误。缺失/未知 spawn receipt 不能报告“未产生进程”。只要 harness、产品或策略退出未确认，就保留挂载；不通过卸载掩盖活跃使用者。确认无消费者后才卸载精确 mount，不使用 lazy/force unmount，最后确认 mount、controller/daemon 均已消失，并复核原制品、原 unpacked bytes/权限与验证源码未变化。

`--serve` 仅提供一个有界 mount lease：输出 `ready` 后，只接受一条 `{"op":"smoke"}` 和最终 `{"op":"release"}`；重复 smoke、未知命令、EOF、超时都失败并进入同一收尾。mounted-candidate 只在该 mount lease 活跃时有效。此接口还不能用于外部双浏览器测试或长期保留策略。

smoke 挂载报告状态保留 `PASS_APPIMAGE_MOUNTED_SMOKE` / `FAIL_APPIMAGE_MOUNTED_SMOKE`；双矩阵使用 `PASS_APPIMAGE_MOUNTED_DUAL_BROWSER` / `FAIL_APPIMAGE_MOUNTED_DUAL_BROWSER`，对应 CI stage 增加 `_STAGE`。构造期仍为 `REFUSED_APPIMAGE_INSTALLATION`。额外原始汇总为 `product-matrices.json`，成功状态 `PASS_MOUNTED_APPIMAGE_PRODUCT_MATRICES`，绑定 `matrices/product/product.json`、`matrices/shared/shared.json` 及实际 SHA。只有请求范围的全部测试、正常消费者/策略/mount 清理、上游 gate 不变及原制品不变均确认才允许 PASS；请求 dual 的 gate 拒绝 smoke 替代。

coordinator 的 ready/final 绑定同一 root worker PID/start；EOF 无 final、乱序、错误 token、过大消息和超时均失败。收尾使用一个最终回执绝对期限，始终保存已有失败回执并独立尝试关闭 handles 和有限等待。各 suite 先确认 owned harness 停止，再处理保存身份的 actors；harness 退出未知时保留 mount。每项清理错误独立保留，不覆盖原始失败。policy 清理证据可与验收失败分别记录，但不能把清理成功转换为矩阵通过。workflow 递归归档 matrix JSON/JSONL/log 与截图。

## 本地证据和仍待原生确认的项目

本地逻辑测试覆盖原 mount/path/ELF/desktop/payload guards、六 UID/GID 只读 reader、严格单 profile 生命周期、编译/内核哈希与未知状态拒绝，以及普通 FIFO keepalive/卸载顺序。新增 `test_matrix.py` 覆盖六步共享内核账本、外部 revision/其它 active 身份变化、活进程阻止删除、回执 EOF/截止时间/worker 身份、独立故障清理及原 smoke 预算；`test_matrix_session.mjs` 覆盖分片、乱序、token、过大/畸形消息、写失败、EOF、超时及并发拒绝。测试不触发本机 mount、sudo、AppArmor、keyring 或产品进程。Windows 下 Linux 专属 launch 拦截测试仍跳过，交原生 CI 验证。

原生 CI 仍须确认：真实 FUSE runtime 能力与 daemon 生命周期；真实 builder AppRun 字节与固定模板渲染完全一致；中文挂载目录中的冷启动；restricted userns profile 添加/进程 attach/精确卸载；私有 keyring 下的 safeStorage；SQLite ABI 与 Xray host；卸载后无残留且原制品未变。静态模板检查和逻辑测试不能代替这些结果。

`research/sources.json` 记录公开源码 URL 与 SHA-256。AppImageKit 12 runtime 源码仅解释行为，尚未证明构建产物中的 runtime bytes 就是该 tag；最终以真实产物行为、制品绑定和清理证据判定。

外层 mounted-smoke.json 与内层 product-smoke.json 是固定且不同的文件。外层保留 productSmokeArtifact 的文件名/SHA，CI stage 在成功前重算内层和环境报告摘要，避免最终报告覆盖原始三项产品 smoke 证据。

原生 run `47127925270` 已验证两架构完整 unpacked gate；x64 的真实挂载/AppRun smoke 两项通过，但卸载失败；ARM64 在策略创建前读取挂载文件遇到 EACCES。Linux 7.0 的 owner-only FUSE 检查要求 real/effective/saved UID 和 GID 六个值都匹配挂载者，只有 `seteuid` 不足，见 [内核契约](research/fuse-owner-contract.json)。当前只读操作改为受控 fork 子进程：先核 SUDO 身份与固定 mount，关闭继承的 privileged FD、清 supplementary groups，再永久设置六个 owner ID 并读回核验。root 父进程始终保持原身份；结果上限 32 KiB、读/退出 20 秒，异常终止后的回收最多再等 5 秒；失败保留原错误及未确认子进程状态。

旧卸载失败没有保存 helper stderr，不能事后断言具体 errno。固定 runtime 源码显示 controller 保留 mount 根目录的 FD1023，并用独立 keepalive pipe 控制 daemon，因此不能只把卸载机械移动到 controller 退出之前。当前先核实际已保存的 controller/daemon PID/start/同镜像 inode/UID，只读检查有界 FD 元数据，要求 FD1023 恰是已绑定 mount 根、daemon 没有该 mount 引用，以及唯一同 FIFO inode 的 controller 读端和 daemon 写端。普通 runner 只以 O_RDONLY、O_NONBLOCK、O_CLOEXEC 复制这个已验证读端，复核 FIFO/owner/flags/双方身份；从不读取 pipe 内容，也不复制其它 FD。源码说明不替代这些当轮运行证明。

消费者清理后先保留该 read FD，再正常终止精确 controller 以释放 FD1023；复核 daemon 和 writer 仍存活且身份未变，才执行精确 mount 的普通 `fusermount3 -u`。保存 exit/stdout/stderr 和 before/after mount；只在零退出并确认 mount 消失后关闭 keepalive，最后核 daemon/全部 runtime 退出。共享 pipe 不唯一、不同 runtime 形态、提前不明原因消失、替换 mount、非零退出或超时均失败；没有 automatic/lazy/force 兜底。失败时记录是否仍持 keepalive 到 wrapper 进程结束，不把后续进程退出导致的未知自动卸载纳入通过证据。这两项修正仍需新原生运行验证，历史失败不升级。
