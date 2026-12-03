# M5 AppImage 双浏览器最小接入方案

状态：开发方案，尚未实现或完成原生验收。当前 frozen smoke 批次先由主负责人提交、发布；本文不修改该批次的执行源码。仅在收到发布完成通知后开始实现。

目标：在同一次正常打包产生的 AppImage、同一真实只读挂载和同一私有桌面/keyring 会话内，直接复用现有普通 22 项与共享 9 项测试及其判定器，补齐 mounted 产品的真实双浏览器、sandbox、进程/策略/挂载清理证据。既有 UI `sandbox:false` 保留；mounted Electron profile 只证明主进程实际 attach，不能代表 UI renderer 已沙箱化。最低 OS、升级回滚和发布信任仍是独立范围。

## 1. 保留的入口与最少新接缝

现有 `ci-stage.py` 仍在完整 unpacked gate、两轮缓存/浏览器检查及 canonical profile 清理通过后进入 AppImage 阶段。继续只调用一次正常 package，不再下载另一批引擎，不重打包，不修改原 `COMMANDS` / `PHASES` 数量，也不改写原 unpacked `gate.json`。

在 `run-appimage.py` 增加明确的双浏览器模式及源 engine-cache 输入。`Verifier` 继续拥有 `mount_image()`、`verify_mount()`、`smoke()`、`cleanup()` 的完整生命周期：先运行现有 smoke，再在挂载仍活跃时调用一个小型 matrix controller，最后统一收尾。默认 smoke-only 行为及现有 `--serve` 协议保持；双浏览器模式不接受 `--serve`，避免把未登记的外部消费者放入 mount lease。复用已经存在的挂载生命周期，无须开放可执行任意命令的 mount RPC。

matrix controller 只执行以下两种固定调用，不复制 HTTP/HTTPS/WS/WSS、共享实例、fail-closed 或 restart 测试逻辑：

```text
node apps/desktop/scripts/test-network-app.mjs \
  --executable <mounted-candidate.executable> --xray \
  --engines-directory <同run的已封存fresh engine cache> \
  --mounted-session <任务会话receipt> --output <appimage/product/product.json>

node apps/desktop/scripts/test-network-app.mjs \
  --executable <同一mounted-candidate.executable> --xray --shared-matrix \
  --engines-directory <同一源cache> \
  --mounted-session <同一任务的shared会话receipt> --output <appimage/shared/shared.json>
```

`--mounted-session` 是待实现的、仅限显式 native M5 的适配入口；不是现有可执行命令。它只传递已验证的 AppImage/mount/candidate/session 身份与父 controller 的专用通信通道，不允许调用者提供任意命令、脚本、环境变量集合或 AppArmor 文本。无该参数时，原 unpacked、Mac、Windows 路径保持原行为。

需要接入的具体文件和职责：

- `run-appimage.py` / `ci-stage.py`：在现有 mount lease 内拥有两轮 harness、独立报告和有界清理；完整阶段完成后才提升双浏览器状态。
- 一个 installation matrix controller：顺序调用原 harness，管理同任务的策略协调器与通信通道，调用既有判定器，封存各层摘要。
- `test-network-app.mjs`：只增加 mounted launch/session 接口；业务测试步骤、普通 22 项、共享 9 项、fail-closed oracle、snapshot.document 及错误/回收规则保持。
- `m4/product/support.mjs` 或一个窄的 installation launch helper：显式构造并验证 mounted AppRun 启动，不 monkeypatch 全局 Playwright；共用原 `captureLinuxElectronLaunch` / `assertLinuxElectronLaunch`。
- `engine-checkpoint.mjs`：保留 copy/seal、main、content、close 的插入点；mounted 模式通过同任务 controller 获取/释放当轮 Cloak lease，不启动第二个持锁 root worker。
- `apparmor-policy.py` / `mounted-policy.py`：复用逐 profile 的文件身份、编译/内核哈希、已登记进程及 attached-process 检查；将全局 revision 的推进交给唯一协调器。
- `m4/run-product-ci.py` / `linux/lifecycle.py`：复用 `app_report_gate` 和按矩阵的 Linux 检查。仅为有真实 mount receipt 的路径增加严格 launch-spec / policy-ledger 参数，不维护另一套 22/9 判定规则。

## 2. 候选、中文只读路径和启动绑定

保留现有任务路径：镜像位于 `<项目根目录>/apps/desktop/release/xray-appimage-installation/<UUID>/AppImage 安装/MultiZen.AppImage`，真实 FUSE mount 位于同 UUID 的 `挂载 路径/.mount_*`。不把挂载内容复制到 ASCII 目录运行，也不把 extract 结果当 AppImage。

现有 `mounted-candidate.json` 继续只在同一 mount lease 活跃期间有效：executable 与 `resources/xray` 指向真实挂载内的仓库相对路径，关键 executable/asar/runtime/core/host/SQLite 摘要与原正常打包 candidate 相同。另绑定 source candidate SHA、AppImage SHA/inode、mount ID/source/device/options、task UUID、sourceCommit、runId/attempt、platformKey、private session ID，以及 AppRun/desktop 审核结果。可移植报告可以把显示路径变成 `<repo>`，供消费者读取的 candidate 文件仍保留真实仓库相对路径。

每次 harness 启动仍以 `--executable` 表示实际 mounted Electron 主程序，供 `inspectProduct()`、实际 `process.execPath`、资源及 PID 身份校验使用。专用 launch adapter 从已验证 receipt 推导同目录 `AppRun`，复核其审核过的字节及挂载身份，按现有 AppRun 环境规则启动，显式 `chromiumSandbox:true`；不允许任意 entry path。矩阵无需重复 URL 功能，使用已审核的 `--` 参数分隔符；既有 smoke 仍证明 URL 只转发一次。

普通矩阵含应用重启，共两次实际 Electron launch；共享矩阵一次。每次均先保存 handle/PID/start，然后保留原始 `ChildProcess.spawnargs` 与独立 Electron CommandLine 六开关证据。mounted gate 必须分别核对 argv[0] 为已绑定 AppRun、运行时 executable 为 mounted 主程序。原 unpacked gate 继续要求二者均为直接主程序，不把路径差异泛化成可绕过检查的选项。

有一处不能原样复用：现 `sandbox-observer.py` 的 sudo reader 先以 root resolve/stat/hash 候选 executable，而 owner-only FUSE 默认拒绝 root 访问。mounted application-only 观察必须走显式适配：复用 `mounted-policy.py` 的精确文件/PID/内核校验；root coordinator 的 `as_owner` 使用受控只读 fork 子进程，永久设置 mount owner 的 real/effective/saved UID/GID 六个值并清空 supplementary groups，root 父进程保持原身份。x64 无策略 worker 时以原普通 runner UID 读取，不调用要求 root 的身份切换。两条路线均产出绑定同一 main 的独立观察。Cloak/Firefox 二进制均位于既有复制缓存目录，继续使用原 observer；不扩大它的通用路径白名单。不能因为无 E profile 就跳过身份/启动证据。

## 3. 两轮缓存和完整原测试

源 cache 就是前段 M5 fresh production bootstrap 已验证并封存的那一份，绑定 `candidate.engineReceiptSha256`、原 archive provenance 和完整 inventory。controller 不复用 ordinary 的 userData 给 shared。

每轮仍由原 harness 创建新的 `apps/desktop/release/network-acceptance/runs/<新UUID>/userData`，执行 `copyVerifiedEngines()`、原 Firefox fixture policy、`sealOwnedEngineCache()` 和原 helper/absence 合同。两个 cache run UUID 必须不同、源 receipt 必须相同；两轮均不得用 `--reuse-engines`。产品从中文只读 mount 执行，所有用户数据、browser profile、临时 CA 和 cache 仍写入已有任务专用可写目录；无需让 canonical Cloak 路径规则接受中文或放宽其 ASCII 守卫。

继续核验原 Chromium 全树/hash 和官方 helper 分发或 absence 合同。absence 仍只是 userns 输入条件，不能替代真实 sandbox。每轮都必须保留两个 engine 的真实 main、网页内容样本、Seccomp/NoNewPrivs、Chromium namespace 分离、各次浏览器重启身份、控制端口回收、pageErrors/cleanupErrors 和 fail-closed 实证。Firefox 只有 terminal process type `tab` 可作为网页内容样本。新 mounted 路径不改变这些门槛。

普通 22 项与共享 9 项均调用现有 `app_report_gate`。将 `LinuxLifecycle.validate_evidence()` 中按单个 matrix 校验的部分抽成共享函数，unpacked 和 mounted 调用同一实现；negative-package/helper/private-runtime 等原门禁仍由 unpacked 入口完整执行，不在 mounted 阶段伪造或重复它们。

## 4. 一个协调器持锁，按完整账本推进 revision

在 ARM64 restricted-userns 路线上，当前两个独立 `PolicyLease` 不能直接嵌套：同一 flock 会冲突，第二个 profile 的合法新增也会使第一个 lease 的旧 revision 失效。不能删除 revision 比较，也不能把所有 namespace 变化都当成自己的操作。

新模式使用同一个任务的单个 privileged coordinator，持有现有 canonical flock 直到所有其管理的策略释放。只有它能执行 add/remove。既有 `PolicyLease` 继续负责单 profile 的固定文本、root-owned 普通文件/FD、mode/inode/hash、精确编译字节、内核 profile identity、已保存 PID/start 和 active-attached 检查。全局 revision 由一个 revision authority 负责，legacy 单 profile 模式仍执行原先的严格单角色规则。

实现时将 profile 名称、文件路径和固定模板选择显式封装为内部 `ProfileSpec`。只允许两个已审核角色工厂：精确 mounted Electron 与当前 UUID cache 的 canonical Cloak。不要在并存生命周期中反复切换模块全局 `PROFILE`，也不要让请求方提供任意模板或跳过锁的布尔开关。编译/内核匹配继续复用现有 `compiled_policy_proof()` / `exact_profile()` 守卫。

现有 standalone smoke 先完成并释放其 E profile。随后新 coordinator 在同一 mount lease 内重新确认两个名称均无文件/内核实例，读取基线 revision `R`，开始自己的新策略 generation；不得借用 smoke 的 inode、内核 identity 或旧 receipt。

成功路径的固定操作序列为：

```text
R      ：E、C 均不存在，保存协调器基线
R + 1  ：add E（本次 mount 的精确 Electron 路径）
R + 2  ：add C1（ordinary 新 UUID cache，名称为 canonical Cloak）
        ordinary 22 项；E/C1 同时有效；包含两次应用 launch
R + 3  ：remove C1；普通矩阵全部消费者已关闭
R + 4  ：add C2（shared 另一新 UUID cache，复用已完全移除的 canonical 名称）
        shared 9 项；E/C2 同时有效
R + 5  ：remove C2；共享矩阵全部消费者已关闭
R + 6  ：remove E；两轮应用、core/host 与所有已附加进程均已退出
```

每次变更必须执行同一事务规则：

1. 验证持有原 lock FD、当前 namespace revision 恰等于账本的 expectedRevision，并验证全部 active profile 的文件、编译 hash、内核 name/mode/attach/hash/directory/inode 与登记值一致；待新增名字必须确实不存在。
2. 为这一个固定角色执行一次 add-only 或精确 remove。新增使用已经校验的同一编译字节；删除前要求该角色已登记进程停止及实际无 attached 活进程。
3. 读回 namespace revision，必须恰加一。目标角色必须达到精确预期状态；所有其它 active profile 的不可变身份必须逐项保持。只有这一步成功，才能把 expectedRevision 推进一并发布 ACK。
4. 写入连续 seq、operation ID、前条记录 SHA、请求/角色/候选/模板/编译摘要、before/after revision、全部 active profile 摘要、目标 file/kernel identity、worker PID/start 和结果。失败/ACK 丢失不重发 mutation；只能读取已保存结果或失败收尾。

每次只读 observe 也要求 revision 与 expectedRevision 相同，并复核 active 身份。既有 profile snapshot 的 revision 不会被“当前读到多少就更新多少”：合法新 revision 只能来自上述已登记、可核对且恰 +1 的一次操作。外部 profile 变化、额外/遗漏变更、错误 hash、inode 替换、同名 preexisting、重复 operation ID 或未知 load outcome 都失败，不能自动重算基线后继续获得 PASS。

E 的 live 身份在 C1/C2 的每次 add/remove 前后均必须相同。C2 必须有新的 file/kernel generation，不能复用 C1 的通过证据。aggregate 重放整个账本，要求期望的六次操作、连续 revision、正确角色顺序、每个 active snapshot 的守恒及最后双角色都不存在。

x64 原生 userns 路线复用相同矩阵/session/cleanup controller，但不创建 E/C，不启动不必要的策略变更 worker；策略账本明确为无 mutation。仍运行真实 namespace preflight、复制资产守卫、三个应用 launch、每轮双 engine sandbox、全部清理和最终 mount 释放。不能为统一报告形状伪造 add/remove，也不能把“无需策略”转换为跳过浏览器 sandbox。

## 5. 复用 checkpoint 插入点的通信和权限边界

parent matrix controller 只启动一个当前 suite 的 Node harness，并通过专用继承双向 FD 与它通信；不占用日志 stdout，不开放 HTTP 服务或任意可连接的系统 socket。若采用 socketpair，Linux `pass_fds` 和 Node fd socket 必须绑定同一保存的 harness PID/start、suite token、run/attempt/source 和递增消息序号。通道 FD 及内部标记在 harness 读入后移除，不传给产品/浏览器子进程。

协议只包含固定操作：登记本轮已 copy/seal 的 cache、登记/观察应用 main、观察 Cloak main、读取状态、释放本轮 cache lease。helper/receipt/preflight 请求复用 `apparmor-checkpoint.py` 当前 request/verify-input 逻辑，要求精确文件集合、当前 suite UUID 和相同 source cache。普通 controller 转发到唯一 root coordinator，harness 不直接提交 shell 命令、模板或任意 sudo 请求。

`openLinuxEngineCheckpoint()` 的现有位置恰在复制与 seal 之后、首次 `_electron.launch` 之前：此处请求 C1/C2 ready；只有已确认 E（restricted 路线）及当轮 C 的严格 receipt 才能启动应用。`main(record)` 保留原 sandbox observer，并向相应角色登记/核验实际 attachment；`content(profileId)` 保留原真实内容采样。`application(actors)` 每次初始/重启均使用 mounted main 适配。`close()` 只释放当前 C，不释放仍服务下一轮的 E。

所有消息和回复有长度/超时上限。失败事件、原始 kernel 白名单观察、完整 root worker JSONL/退出状态、当前 ledger 和 cleanup 结果单独保留。controller/harness/worker 的未知退出或部分消息不能转换为“未产生策略/进程”。

## 6. 清理和失败路径

成功时每轮沿用原 harness 的清理：关闭应用/其 core-host、全部浏览器及控制端口、测试 peer/fixture，保存 PID/start 与回收证据；随后 checkpoint 请求释放 C。controller 等待该 harness 正常退出、C 已移除、源/复制 Chromium 清单未变，才启动下一轮。

两轮完成后，验证 E 下全部已登记 app/host/core 与实际附加进程均停止，释放 E，关闭 root coordinator 并确认账本闭合，再允许 `Verifier.cleanup()` 卸载精确 FUSE mount。mount/controller/runtime daemon 全部结束且原 candidate/AppImage/unpacked 权限与字节不变后，外层私有 keyring/session 才结束。

任何一轮失败都保留原始失败，不启动下一轮新工作；未执行的 matrix 明确标注未运行。先停止仍可能产生子进程的 owned harness，再处理已保存身份的应用/浏览器/fixture，按严格账本尝试释放当前 C/E。若 revision、file/kernel ownership 或消费者退出不确定，保留未知策略和挂载状态，完整门禁失败；不 force/lazy unmount，不 kill 未确认身份，不用移除策略掩盖仍活跃进程。仍应尝试其它可独立安全完成的 owned cleanup 并记录全部结果。

## 7. 报告和完成条件

保持各层文件独立：原 smoke 的 `product-smoke.json`、`mounted-environment.json` 不覆盖；新增 `appimage/matrices/product/product.json`、`appimage/matrices/shared/shared.json`、两轮 `linux-sandbox` 证据、policy ledger/final receipt、`appimage/product-matrices.json` 汇总。外层报告绑定固定相对文件名、实际 SHA、原始 session 及每个应用/Cloak main 的策略 attachment，不能只信内层 status。

完整 mounted 双浏览器通过需要同时满足：同 package/candidate/source/session/mount；现有 smoke 通过；普通 22 项与共享 9 项原判定器通过；三个真实应用 launch 独立证据；两个不同 UUID 的完整 cache/helper/absence 合同；每轮两 engine 的实际 sandbox 和回收；restricted 路线完整六步策略账本及真实 attach；无策略路线零 mutation 且真实 userns/content 证据；全部 harness/product/fixture/策略/mount/controller 正常清理；原制品和冻结源码不变。

双浏览器模式使用独立的 `PASS_APPIMAGE_MOUNTED_DUAL_BROWSER` / `FAIL_APPIMAGE_MOUNTED_DUAL_BROWSER` 结果及对应阶段 receipt；默认 smoke-only 保留现有状态。期望双浏览器模式的 gate 不能接受 smoke-only 状态替代它。

`appImageDualBrowserAcceptance` 只能在这些证据及外层私有 session 正常结束后置 true。smoke-only 仍为 false。完整 release、最低 OS、升级回滚等声明不能随此字段自动提升；UI renderer sandbox 接受字段仍为 false。其它汇总字段按它们自己的已声明验收范围判定，不直接复制此布尔值。

实施顺序及退出条件：

1. 当前 frozen smoke 批次先发布，取得真实 Linux 新结果；本文不影响该次候选。收到主负责人明确通知后才修改执行源码。
2. 先引入内部 ProfileSpec/revision authority，复用原 per-profile guards；用必要的多角色状态/并发/失败回收拒绝测试验证账本，legacy 单角色行为不可降级。
3. 接入 mounted launch/session 和两个 checkpoint role，复用原 harness/gates；用最小跨文件合同检查覆盖路径、来源、消息、报告及清理，不重复实现测试器。
4. 同一 native workflow 原生执行两架构完整路径。按实际失败调整，保存新 run/source-bound 证据；只有上述全部条件通过，才结束此工作项。逻辑测试、方案文档和 smoke-only 结果均不是该完成条件。

## 已实现、待原生验收

方案已接入上述独立 coordinator、共享矩阵/沙箱 gate、AppRun adapter、受限继承通道及固定预算。legacy smoke 默认保持；workflow 显式选择 dual-browser。根协调器 EOF/最终回执使用绝对期限，PID/start 与最终失败证据保留；清理每项独立执行，未确认 harness 停止时不声明 actor/mount 清理完成。keepalive 与普通卸载使用已单独发布的 v2 最小修复，不接受 automatic/lazy/force 回退。

本地验证覆盖原 Linux 71 项（70 PASS、1 个 Windows symlink skip）、AppImage 37 项、matrix Python 16 项、相关 Node 17 项（15 PASS、2 个 Linux-only skip）；12 个 Python AST、4 个 MJS 语法与 workflow YAML 解析通过。YAML 解析不等于 GitHub server 表达式验收。本机没有运行 mount、sudo、AppArmor、桌面产品或浏览器矩阵；mounted 双浏览器仍等待主负责人审查及原生 CI。
