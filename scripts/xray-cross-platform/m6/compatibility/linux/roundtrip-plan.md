# Linux A → B → A → B：同一私有会话的受限运行方案

状态：主负责人已批准两批实现及 1240 秒独立预算。Linux 合同、actor/lease 状态机、受限 frozen worker、同会话 coordinator 和独立四阶段 runner 已实现；默认开关仍为关闭，尚未进行原生往返验收。genuine Linux A 准备仍以其原始 native receipt 为准；准备、helper 配置和本地逻辑测试均不等于往返通过。

## 复用范围和插入位置

现有 `run-linux-ci.py validate` 先执行完整 unpacked 门禁，再执行同一 session 的 AppImage 阶段。新增唯一运行 hook 放在两者均通过并且所有 mounted policy、consumer、FUSE runtime 已清理之后，返回 `desktop-session.py` 之前。此时仍使用同一普通 UID、HOME、DISPLAY、D-Bus、private XDG/keyring，不能另开 workflow step 来替代。

内层不能等待尚未生成的 `m5-gate.json` 或关闭后的 `private-session.json`。前置条件读取当轮 `gate.json`、`candidate.json`、`environment.json`、`session-context.json`、`prepared-runtime.json` 和已经验证的 AppImage stage/raw cleanup；外层既有 M5 gate 继续负责最终私有会话正常关闭。M6 内层报告明确记录 `privateSessionClosure: DEFERRED_TO_M5_OUTER_GATE`，不伪造关闭证明。请求了 M6 而其失败时，runner 返回非零并保存 M6 原始原因；前段 M5 证据不重写。

hook 接口：新 `roundtrip-ci.py.run_in_session(runner)` 返回退出码，自有证据放在 `M5 OUT/m6-roundtrip/`，由既有 M5 JSON/log artifact 规则保留。显式 `XRAY_M6_LINUX_ROUNDTRIP=1` 才启用，默认 0 保持当前行为。共享改动仅为 validate 末尾将 AppImage 成功返回分成“保存 code、失败原样返回、调用 M6 hook”，以及 desktop-session 的环境白名单和独立 budget 接口；既有 20 秒首次 readiness 不变。

## 两份候选和同一用户数据的 admission

A 必须来自已实现的 `linux/baseline-build.json`，状态为 `PASS_GENUINE_LINUX_BASELINE_PACKAGE`，旧源码严格为 `6ff86bcc…a06ee`，验证源码为本次 GITHUB_SHA，target/run/attempt 与 M5 一致。读取其完整 package inventory、before/after helper、实际 Electron ABI 和 owned staging marker；重新核验原文件。A 路径只能从 owner marker 推导为：

`<RUNNER_TEMP>/m6-linux-a-<已存在标识>/source/apps/desktop/release/m6-native-a/<本架构unpacked目录>/@multizendesktop`

不接受仅凭前缀匹配的任意目录；marker 的 nonce、旧/新提交、sourceDirectory、run/attempt、target、文件 identity 和 frozen receipt SHA 必须全部匹配。A 只含原来的三项 Xray 资源，继续声明 Linux unsupported；不得补入 B 的 host/core/ASAR。

B 使用刚完成同轮 M5 验收的 unpacked candidate。路径从当前 `candidate.json` 和正常打包 receipt 推导，核完整六摘要、原 helper、manifest、同源码/run/attempt以及 package inventory。B 不借用 mounted 路径或其临时 profile；M5 mount 必须已经正常释放。A/B 的 app.asar 和 main hash 必须不同，版本字符串相同不能冒充 installer 升降级测试。

新增任务目录只放 owner marker、一份全新的 userData、运行记录和私有 fixture。四次启动传同一个 `MULTIZEN_USER_DATA_DIR`，实际 app.getPath(userData/sessionData)、UID/EUID、HOME 摘要、applicationName/appId 和 Electron/ABI 都逐次读取核验。HOME 保持原值，不读取用户已有配置。settings 只在首次启动前写任务自身的非业务启动选项；节点、凭据、实例、代理、引用和 enabled 意图全部通过原 public IPC 创建/修改，后续不直接写 DB、不重置 userData、不替换凭据。

复用 `assertFutureSession` 并补活性证据：sessionId、prepared proof、D-Bus 地址摘要、DISPLAY 和四个 private XDG 路径必须与 M5 上下文相同；每阶段的真实应用还必须读回这些环境身份。Secret Service 名称应由同一 session bus 持有，实际 safeStorage available、backend 非 basic_text/unknown，并由保存凭据后的真实认证流量证明可用。准备阶段的 Node ABI 或 M5 storage probe 不替代 A/B 自身证明。

## Root coordinator 的最小权限面

现有 mounted coordinator、`ProfileSpec` 构造正则、mounted path whitelist、`RevisionLedger.ORDER` 六步序列全部保持不变。M6 新模块定义一个内部 `ExactRoundtripSpec`，只提供与 ProfileSpec 相同的 name/path/render 接口；名称固定为 `multizen-xray-m6-<taskUUID>-a` 或 `multizen-xray-m6-<taskUUID>-b`，路径固定 `/etc/apparmor.d/<该名称>`，文本只授予已证明 executable 精确路径的 `userns,`，不接收模板、任意名字、通配符或 skip-lock 参数。

新 `RoundtripOps` 继承已审查 `NativeOps` 的文件 FD、parser、compiled/kernel hash、process label 和 cleanup 方法，只替换该角色的输入核验及固定 spec。A 路径在已证明的 runner-temp 包内，B 在正常 M5 candidate 内；两者都核固定 inode/device/UID/mode/完整 hash、helper、ELF 架构和原报告。请求方不能提供任意 sudo 操作或 root callback。

ARM restricted-userns 路线使用一个 frozen-source root worker，整个往返只持有一个现有 canonical flock。root 只执行父进程捕获并绑定到本次 Git/source 的代码，不 import 可变工作树。开始时确认 canonical Cloak、之前的 mounted lease 和本任务 A/B profile 都不存在；之后只能操作本任务两个名字。worker 不运行产品、不读凭据、不修改 sysctl、不修改 helper、不杀未登记进程。

x64 只有真实 native-userns preflight 支持时，使用相同 actor/FSM 和独立 main/启动证明，但不启动无必要的 root worker、不制造策略 mutation。两条路线都显式 `chromiumSandbox:true`，保留原始 spawnargs 和独立 CommandLine 六开关检查。既有 UI `sandbox:false` 仍单独记录，不能据此声称 UI renderer 已沙箱化。

## 固定八步策略账本

应用阶段严格串行，任一时刻最多一个 A/B profile。采用新 `RoundtripRevisionLedger(RevisionLedger)`，仅在新类中固定 ORDER 为四次 add/remove；内部角色仍为既有 `electron`，不扩大 `PolicyLease` 的外部角色接口。每个 pending/entry 另绑定固定 stage index、A/B 角色、输入 receipt SHA 和 operation ID，这些字段进入现有 SHA 链。parent 的 compiled/file/kernel/revision 检查原样复用。

1. `R+1 add A1`：精确 A 路径；A-create-unsupported。
2. `R+2 remove A1`：全部 A actors 停止、无 attached 活进程、文件和 kernel identity 均未变化。
3. `R+3 add B1`：精确 B 路径；B-enable-and-save。
4. `R+4 remove B1`：本轮应用、host/core/guardian/端口全部清理确认。
5. `R+5 add A2`：同 A 包的全新 lease generation；A-unsupported-rollback。
6. `R+6 remove A2`：与第一轮同样的退出和所有权证明。
7. `R+7 add B2`：同 B 包的新 lease generation；B-restore-and-authenticate。
8. `R+8 remove B2`：全部 owned actors 停止，最终无本任务 profile，关闭 worker 和 flock。

每次 mutate 恰推进一个 namespace revision；任何外部 revision、缺失/重复 stage、错误 attach/compiled hash、preexisting profile、ACK 丢失或部分 load 都失败，不重试 mutation，不重新取基线。重复使用 A/B 包不重复使用旧 file/kernel/PID 通过证据；依靠“先确证 absent、exclusive create、新 load revision”证明新 generation，不假设文件系统永不复用 inode。abort 只按已确认 active 的逆序尝试清理，结果始终保持失败。

## Actor 与 lease 的顺序合同

父进程首先绑定任务 runner/harness 的 PID/start/session，然后才允许 begin-stage。获得 lease ready 后才启动对应应用；一旦有 ChildProcess handle，先保存 PID/start/expected executable、UID、parent/group/session，再做其它可失败检查。应用树观察复用原生 process observer 和 `inspectProcess`/`captureApplicationProcesses`/`captureProductCores`；新增代码只表达 Linux 的确切包边界和阶段绑定，不重写 Mac/Windows loop。

阶段协议固定为 `begin-stage → register-main → observe-main → register-actors/observe → end-stage`，四轮后才 `finish`。消息限长、递增 seq、task/session token 和绝对截止时间；无公共监听端口、无任意 PID/路径请求。root worker 只接受已授权 A/B main 的观察；完整 attached-process 检查继续防止漏记子进程后卸载。ordinary harness 保存所有 application child/host/core/guardian 身份并完成端口回收证明。

每阶段先通过原产品关闭路径停止运行时，再关闭应用，确认已登记 actor 与全树观察的 actors 都消失或同 identity 已停止，最后请求 remove lease。若 harness 退出未知，不能宣称 actor 集合封闭；不开始下一阶段。forced owned cleanup 只用于失败收尾，永远不能升级为 PASS。清理每项独立尝试并保留主错误；未知所有权的 profile、进程和文件保持现场。

独立 VLESS peer 使用 B 的已验证 core，由普通 harness 启动，位于应用 lease 外；其 PID/start 与 1024-byte sentinel 四阶段间不变，证明关闭本轮应用不会清理独立服务。全部阶段完成后才关闭 peer。任何 app/host/core/sentinel 身份不明、回收失败或端口仍占用都失败。

## 四阶段业务与证据

复用现有 POSIX `ROUNDTRIP` 说明、`stableState`/`preservedState`、public IPC allowlist、受控认证 proxy/Xray fixture、原生 observer 和只读 ciphertext helper。现有 Mac `assertFourStages` 写死 darwin storage，因此新增 Linux 校验器只增加 Linux backend/session/actor/lease要求，不改 Mac 文件。

- A1：public IPC 保存一个加密节点、一个有认证的普通代理、两个 initially-disabled 实例和普通路由；真实普通代理认证成功；Xray preflight/enable 明确 unsupported，运行时无 host/core。
- B1：读取同一数据，启用既有实例并创建 Xray/chain/app 引用；四类受控请求均真实成功并符合代理计数；记录完整 enabled/reference 状态。
- A2：保留 B1 的 enabled 意图、引用和密文；Xray/chain/app 明确拒绝且观察窗口内无对应流量/host/core，普通认证代理仍成功。
- B2：不重新写凭据或节点，恢复既有 enabled 实例，generation 与 B1 不同；四类受控请求再次成功，证明跨包凭据仍可用。

ciphertext 只读摘要是补充证据，不能替代实际认证请求；报告不保存凭据值、URI、数据库内容或 D-Bus 原地址。每阶段绑定 package/source、app actor、同 session/account、真实 Electron/ABI、storage、已保存业务状态、请求计数、独立 peer、清理及 policy entry。没有浏览器引擎启动，因此该结果不宣称浏览器升级兼容性。

## 文件和阶段化退出条件

第一批仅新增本目录 `roundtrip-contract.mjs`、`roundtrip-state.py`、必要测试及本方案：验证 admission 必填绑定、阶段状态机、actor 登记/停止顺序、独立八步 ledger 与旧六步不变。只用假 OS/有限文件 fixture，不启动 GUI、root worker或 AppArmor。

主负责人核对上述名字/路径/lease 边界后，第二批再新增 `roundtrip-policy.py`（frozen worker与受限 Ops）、`roundtrip-session.mjs`（继承通道/launch）、`roundtrip-ci.py`（最小 session hook入口）及 Linux 四阶段执行器。M5 共享改动仅包含明确列出的 hook 和单独预算增量，不改 mounted 模块或已有 20 秒 readiness。

预算为每阶段业务 180 秒、独立 cleanup 60 秒，admission（含 fixture 准备）120 秒、worker startup 90 秒和 close 70 秒，总增量 `4×(180+60)+120+90+70=1240` 秒。session 预算已通过开关条件接入，job 增量为向上取整 21 分钟，由主负责人在 workflow 中接入。controller 为最后 worker close 预留 70 秒；旧 A 的最长 50 分钟准备发生在 session 前，不能混入或重复计算。消息、IPC/native probe 和清理均使用阶段剩余时间，故障下所有 actor 共用一个 60 秒聚合期限。独立 peer 在 admission 前登记给普通 controller，执行器异常退出后仍可按已保存 PID/start 单独收尾；执行器退出未知时保留现场。

最终 native 完成条件：两架构各自同候选/同 run-attempt 的 A/B 包、同 session四阶段真实流量及 unsupported rollback、ARM 精确八次 mutation 或 x64 零 mutation、所有 actor/策略/fixture 正常退出、原 A/B/源码/private runtime 不变，以及既有外层 session 正常关闭。原始 `roundtrip.json` 使用已有 `PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP` 结果名，配套 `gate.json` 保留同 run/source/session 的严格绑定。缺任何条件都未完成；macOS 13、installer semver 和全发行验收不随之提升。
