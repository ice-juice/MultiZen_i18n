# M5 Linux desktop preparation

状态：独立 Linux unpacked 产品 CI 已执行首轮，完整门禁尚未通过，详见上级 [M5 记录](../README.md)。`47086368145` 已通过两架构的 Electron、真实存储、构建、helper、启动、组件、进程故障和负向包矩阵；浏览器阶段在启动前发现官方 CloakBrowser 没有分发 helper。以下资产契约修正已通过本地逻辑检查，真实浏览器沙箱和 ARM64 AppArmor lease 仍待下一轮原生执行。本机未安装依赖、运行 sudo 或修改系统配置，此处不是发布 workflow。

## 独立只读环境能力探针

`capabilities.py` 与独立 `.github/workflows/xray-linux-environment.yml` 草案只核对环境前提，不调用产品 runner 或启用 M5。矩阵逐项沿用已成功 M0 YAML 中的 `ubuntu-22.04 / x86_64` 和 `ubuntu-24.04-arm / aarch64`。workflow 使用 runner 自带 Python，记录实际 Python 版本/可执行文件 SHA；不设置项目 Node，不安装包或启动桌面服务。checkout 的 `GIT_DEFAULT_HASH=sha256` 只作用于 checkout，Git 身份按实际 object format 校验，支持 40 位 SHA-1 与 64 位 SHA-256，不依赖 Node。

```text
python3 -B scripts/xray-cross-platform/m5/linux/capabilities.py \
  --target=linux-arm64 \
  --output=scripts/xray-cross-platform/evidence/m5/environment/linux-arm64/capabilities.json
```

探针记录 OS、架构、内核、runner image、Git SHA，以及每个输入脚本/相关生产源码/两个 workflow 的 SHA-256；这些文件必须与该 commit 的 Git blob 逐字节一致，结束时再次核对。它读取 userns sysctl、最大 namespace 数、AppArmor enabled/hash_policy，并通过**一次** `sudo -n` 执行内存中的固定只读 Python 代码，读取 root securityfs revision、loaded profiles、`policy/profiles` 的 name/mode/attach/sha256 可读性、userns_create feature、kernel policy versions、ABI 4.0 文件和固定 profile 是否预先不存在。hash_policy 同时保留普通用户与 root 的观察结果，不把权限拒绝解释为 N。

唯一 parser 动作为普通用户执行 `--version` 和 `-Q -K`：对使用虚构 UUID userData 路径的 canonical 文本做语法检查，不创建该目录、不加载/卸载 profile、不写 parser cache。sudo 子程序不启动 parser，不安装包、不更改 sysctl/权限、不创建 root 锁，也不调用 checkpoint 的 apply 模式。

缺少可读字段、hash_policy 未启用、同名配置已存在、revision 读取期间变化、ABI/parser 不支持等条件时返回 `BLOCKED_ENVIRONMENT` 和逐项 blockers（退出码 2）。字段齐全只返回 `PASS_READ_ONLY_ENVIRONMENT_CAPABILITIES`。`canonicalCheckpoint.status` 另行区分 `READY_FOR_SCOPED_PROFILE_LIFECYCLE_TEST` 与 `NOT_REQUIRED_CURRENT_POLICY`：Ubuntu 22 未被所记录 sysctl 限制时，不需要此 profile，即使 AppArmor 4 相关字段缺失也不能据此认定产品无法运行。所有结果都不证明 user namespace 实际可用、profile 生命周期、浏览器沙箱或 M5 产品验收。

workflow 只上传指定 evidence 目录中的 JSON/log；即使门禁被阻塞也保留报告。当前提交仅包含草案与逻辑检查；由主代理审查后统一提交/推送触发原生只读探针，不能将本地测试当作 runner 已满足条件。纯逻辑检查为 `python -B scripts/xray-cross-platform/m5/linux/test_capabilities.py`，不会调用实际 Git、sudo、parser 或 securityfs 读取。

目标环境限定为 GitHub-hosted Ubuntu 22.04 x64 与 Ubuntu 24.04 ARM64。它们是计划运行的候选环境，不能据此声明最低 Linux 系统、其他发行版或未知设备已获支持。实际 AppImage 挂载、nosuid/FUSE、安装与升级回退仍需单独门禁。

## 已核对的生产行为

`LinuxSandboxManager` 位于 `apps/desktop/src/main/linuxSandbox.ts`。`detectMechanism()` 先读取 `unprivileged_userns_clone`，再读取 `apparmor_restrict_unprivileged_userns`；它没有检查 `chrome-sandbox` 是否已经具有有效 SUID 权限。受限状态下，它可能返回 `noSandbox:true`。其 AppArmor 检查只识别固定 profile 名和 `<userData>/chromium/cloakbrowser/**/chrome` 路径文本，不能用任意另名的 exact-binary profile 冒充已接通。

`ChromiumBrowserDriver.ts` 还会在确认 sandbox 启动失败后重新启动并添加 `--no-sandbox`。因此仅为 helper 设置 root:root 4755，不能保证当前产品在 Ubuntu 24.04 受限策略下保持 sandbox。此处尚未安装任何 AppArmor profile，不修改全局 sysctl，也不把打开业务页当作安全启动证明。最小候选是下面的每轮缓存 scoped profile，先验证现有生产路径能否安全工作；不预设必须新增生产 SUID 业务分支。实际参数、内核 attach 与运行边界不可观测时仍为 BLOCKED。

Chromium 的实际目录是 `<isolated userData>/chromium/cloakbrowser/<version>/.../chrome`，精确路径来自引擎 receipt 的 `provenance.engines.cloakbrowser.binaryRelative`。Camoufox 是 `<isolated userData>/camoufox`，不使用 Chromium 的 SUID helper，仍需保留其原生 sandbox 并单独取证。

共享 `test-network-app.mjs` 在内部创建新的 run UUID 和 userData，再调用 `copyVerifiedEngines()`。文件复制不会保留已分发 helper 的 root 所有权；只处理下载缓存没有作用。Linux M5 检查点在复制/seal 后完整校验源/副本 Chromium 树，再按原版资产契约准备实际分发的 helper 或绑定无 helper 的 userns 路线，随后观察实际浏览器，并在既有 cleanup 后释放 profile。Mac/Windows 不进入这条路径。

M4 默认路径仍自行准备私有运行时。新增 M5 显式 `prepared_runtime_report` 入口在验证原生工具链、当轮 source/commit、receipt、Electron/SQLite 和 root helper 身份后复用已准备输入，不再次执行 M0 `prepare-ci-runtime.py`，防止 `npm ci` 或重新提取覆盖已配置权限。

## Ubuntu 24.04 的最小 scoped AppArmor 候选

**有条件可以保持生产代码不变。** 当 `unprivileged_userns_clone` 不为0、限制来自 AppArmor、内核与 parser 支持 ABI 4 的 `userns` 规则时，现有 `verifyActive()` 会在同一 cache 的 canonical 文件实际存在并通过 live profile 检查后返回true，`resolveForLaunch()` 随即选择 `noSandbox:false`。它不需要走 unpacked 包不受信任的 pkexec installer 路径，也不需要把 SUID 能力加入业务判断。Ubuntu 24 ARM 是否满足这些条件，要用真实 runner 证据决定，不能由版本名称推定。

候选文本与生产 `buildProfileText()` / `install-apparmor-profile.sh` 完全相同：

```text
abi <abi/4.0>,
include <tunables/global>

profile multizen-cloakbrowser <本轮绝对userData>/chromium/cloakbrowser/**/chrome flags=(unconfined) {
  userns,
}
```

这里只允许本轮 `<项目根目录>/apps/desktop/release/network-acceptance/runs/<UUID>/userData` 的引擎版本目录。禁止 workspace 根、用户 HOME、公共缓存或多轮目录的 wildcard。`flags=(unconfined)` 是当前生产 canonical profile 的语义，不是关闭全局 AppArmor；它只为附着到该任务路径的程序明确允许 user namespace。仍要验证 Chromium 实际启动参数与内核 profile label，不能从 profile 名称推断全部 renderer/GPU 的 confinement。

当前 CI guard 的步骤与验证边界：

1. 取得该固定 profile 名的独占任务锁。安装前读取 `/etc/apparmor.d/multizen-cloakbrowser` 的 lstat 和内核 loaded-profile 列表，保存“文件完全不存在、内核无精确同名 profile”的证据。存在文件、符号链接、目录、已有同名加载项或无法读取状态时拒绝，不覆盖、备份后替换或删除他人的配置。
2. 在完成引擎复制和 receipt/版本/SHA校验后计算唯一 attach path；额外拒绝路径中的空白、遍历和 AppArmor 元字符。生产 installer 的正则只验证路径形状，不验证任务所有权、binary SHA 或现存 profile；这些必须由 CI wrapper 补足。
3. 使用相同 canonical 文本，先执行 parser 的 `-Q -K` 语法检查。生产 installer 自身使用固定文件覆盖和 `apparmor_parser -r`，没有并发所有权保护。当前 CI 检查点采用独占创建与 parser 的 add-only 语义，不执行 production installer，也不把它的 `--remove` 用作 cleanup。
4. 加载后要求内核精确 profile 名与预期模式。生产 `verifyActive()` 使用名称前缀匹配、在列表不可读时可能仅凭文件判断；CI不能沿用这两个宽松条件。每次真实 Chromium launch 保存的 PID/start 必须仍匹配，`/proc/<pid>/exe` 必须等于 receipt 中该版本的 chrome，摘要不变，`/proc/<pid>/attr/current` 必须表明该进程实际附着到本次 profile。argv出现 sandbox禁用开关或 driver 的无sandbox重试即失败，不得计为通过。
5. 普通与共享矩阵按顺序执行。每轮产品重启保持同一 userData，profile覆盖该轮所有版本/环境；换到新 run UUID之前，先让旧轮所有owned browsers、产品与fixture清理完成，再卸载旧profile并安装新轮profile。不能让两个不同userData同时争用固定 `multizen-cloakbrowser` 名称。
6. `finally` 只能清理本轮拥有的状态：检查保存的文件inode/hash/owner、canonical attach path和可取得的内核profile身份仍一致，再卸载并删除该文件，确认同名内核项和文件均消失。发现外部替换或身份不可确认时保留现场并报cleanup失败，不能执行无条件 `--remove`。接口现已按 Linux v6.8 的实际内核源码实现，policy identity/attach/hash/revision 的运行时可读性仍须在原生 runner 上确认。

该候选只解决本任务 CloakBrowser 的 userns attach，不代表全系统策略放开，也不替代私有/实际包 Electron 的精确SUID helper、Camoufox原生边界、AppImage或未知设备验收。`desktop-session.py` 现在只接受当轮真实 preflight：不受限时必须有实际 namespace 证明，受限时必须逐轮取得真实 scoped profile 生命周期证据。Linux unpacked runner 和独立 workflow 的首轮候选已实现，原生完整产品验收仍待执行。

## 新增 canonical AppArmor 检查点接口

`apparmor-checkpoint.py` 是 harness 的常驻子进程；`apparmor-policy.py` 是其纯函数与提权 guard。它们不启动产品、不启动浏览器。先完成引擎复制、现有 Firefox 临时策略写入和 `sealOwnedEngineCache()`，使本轮 `userData/engine-cache.json` 已存在；资产/helper 合同由独立 `sandbox-helpers.py` 门禁负责。随后在实际产品首次 launch 前启动检查点，并等待 ready。普通与共享矩阵必须顺序使用固定 profile 名。

```text
python3 -B scripts/xray-cross-platform/m5/linux/apparmor-checkpoint.py \
  --target=linux-arm64 \
  --engine-cache=<任务拥有的fresh-engine-cache> \
  --copied-user-data=<项目根目录>/apps/desktop/release/network-acceptance/runs/<本轮UUIDv4>/userData \
  --preflight=<同一run的sandbox-preflight.json> \
  --output=scripts/xray-cross-platform/evidence/m5/<本轮>/apparmor.json \
  --max-seconds=1200 --apply
```

省略 `--apply` 时只核对原生临时 CI 上下文、checkout commit、生产 installer、引擎副本和同 run preflight，输出 `READY_FOR_NATIVE_APPARMOR_CHECKPOINT`，不调用 sudo。实际 apply 限定 GitHub-hosted 原生 Linux 普通用户；提权 worker 核对 `SUDO_UID`、chrome 与两份 receipt 的三个精确输入文件身份，helper 明确分发时才加入第四个真实文件。两种合同都重新核对源/副本完整 Chromium 树、receipt、版本、摘要和 ELF 架构，并单独绑定 scoped preflight 的文件 SHA、commit/run/target。路径仅接受规范 ASCII 路径和一个标准 UUIDv4；空白、中文、引号、冒号、AppArmor 元字符、路径别名及全局缓存均拒绝。

标准输入、输出各使用一行一个 JSON 对象；每条消息最多 64 KiB、最多 64 个不同浏览器身份，lease 时限为 60–2400 秒：

- 输出 `{"event":"ready","status":"ACTIVE_TASK_APPARMOR",...}` 后才可启动本轮产品。该状态仅证明当时的精确 profile 已实际加载。
- 每次 Chromium 启动后，使用现有身份观察器保存的 Linux `/proc` start ticks 发送 `{"op":"observe","pid":1234,"start":"56789"}`，不能用当前时间或猜测值代替。成功返回 `event:observed` / `PASS_OWNED_CHROMIUM_APPARMOR_ATTACHMENT`；它绑定 PID/start、当前用户、实际 `/proc/<pid>/exe` inode、receipt 中的 SHA、没有 sandbox 禁用开关及精确 AppArmor label。失败返回 `event:observation-failed`，检查点继续持锁，以便 harness 关闭浏览器后再 release；后续清理成功也不能把失败观察改成通过。它不证明 renderer/GPU 的全部 confinement。
- 在产品、浏览器与测试 fixture 全部正常退出后发送 `{"op":"release"}`，等待 `event:finished` / `PASS_TASK_APPARMOR_LIFECYCLE`，并检查 `cleanup.confirmed`。只完成 profile 生命周期而没有 observe 记录时，不能声称浏览器 attach 已通过。
- harness 的 `finally` 应先完成已有 owned-process cleanup，再 release 检查点。EOF、超时或控制器中断会触发提权 worker 的 `finally`；仍有已保存浏览器或任何同 profile 的活动进程时拒绝卸载。未知 add 结果、文件被替换或内核身份变化都保留现场并报告失败，不重试未知变更、不终止未知进程。

Guard 将固定 `/run/lock/multizen-xray-ci-apparmor.lock` 作为 root:root 0600、空内容、单链接的非阻塞 `flock`；锁从预检持有到最终收尾。该稳定锁 inode 保留，避免删除锁文件后不同调用锁住不同 inode。安装前要求 profile 文件、符号链接和目录均不存在，且内核没有同名或同名子 profile。校验生产 installer 的**精确 LF Git blob SHA-256** `ede2fcd041818063c3f6eef95bf2646576fb3a1115ea85541f196cc67de942e7` 及 canonical here-doc；不执行其覆盖文件、replace 或 `--remove` 路径。

首次创建使用 `O_EXCL | O_NOFOLLOW` 并保留 FD；parser 只执行 `-Q -K` 语法检查、`-a -K /proc/self/fd/<owned-fd>` add-only 加载，以及身份复核后的 `-R -K` 卸载，单次上限 12 秒，不写 parser cache。清理要求原文件的 root owner、权限、inode、mtime/ctime 和 SHA，以及实际内核 policy 目录 inode、name、mode、attach、sha256 和 namespace revision 全部仍相同。卸载后要求 profile 消失、revision 恰好递增，再复核并删除原文件；任何外部策略修改也会保守阻止清理。不会更改全局 sysctl、AppArmor 开关或别人的 profile。

内核接口依据为 [Linux v6.8 apparmorfs.c](https://kernel.googlesource.com/pub/scm/linux/kernel/git/torvalds/linux/+/v6.8/security/apparmor/apparmorfs.c)：root `revision`、kernel magic `policy` 链接及 `policy/profiles/<name.id>/{name,mode,attach,sha256}`。guard 先要求 `hash_policy=Y`；字段缺失或不可读就拒绝/失败，源码核对不代表实际候选 runner 的功能已验证。它使用真实 profile 文件和真实内核状态满足生产 `verifyActive()`，没有 mock active、替换生产判断或注入 `--no-sandbox`。

本地只运行：

```text
python -B scripts/xray-cross-platform/m5/linux/test_apparmor.py
python -B scripts/xray-cross-platform/m5/linux/test_helpers.py
```

新增测试使用内存中的文件/内核/锁状态模拟，以及临时报告文件；不调用真实 parser、sudo、进程信号、profile 加载或系统目录写入。覆盖 preexisting 拒绝、部分写入、add 结果不确定、文件/内核身份替换、活动浏览器、协议边界、源码模板与 receipt 绑定。原生 Linux 集成、两个发行版候选、真实浏览器矩阵和 AppImage 验收仍未开始。

## 工具与边界

`sandbox-helpers.py` 默认只读检查并输出候选。只有显式 `--apply` 且通过 M0 的 GitHub-hosted Linux 上下文校验时，才调用原 M0 的单文件描述符操作。它不修改 M0 源码，不递归 chown/chmod，不更改 AppArmor 或 sysctl。

- `private-electron`：固定 M0 私有 Electron 33.4.11 路径，校验准备报告、架构、Electron 与 helper 摘要。
- `packaged-electron`：从当前 sourceCommit 的 product candidate 定位 unpacked 主程序，绑定实际 executable SHA，包旁 helper 必须逐字节等于固定私有 Electron helper。
- `copied-chromium`：只接受本任务新 run 的 userData；源 cache 必须来自已验证公共归档的 fresh production bootstrap system route。先按 sealed receipt 完整复核两份 Chromium 文件/链接清单。声明分发 helper 时保留源/副本 SHA 和精确 4755 守卫；原版明确未分发时，只输出 `VERIFIED_CHROMIUM_USERNS_INPUTS`、`helperConfigured=false`、`privilegedTargetCount=0`、`sandboxRuntimeVerified=false`，并要求 `--preflight` 绑定同 run 的真实路线。不复制外来 helper，不把缺失自身当作沙箱通过。

两份首轮实际 receipt（各 1362 条，其中 Chromium 各 672 条）都只有 Camoufox 的 `libmozsandbox.so`，没有 CloakBrowser helper。新合同同时拒绝 source 或 copy 的额外 `chrome-sandbox`、`chrome_sandbox` 及其他带 sandbox 名称的别名/空目录；声明后文件消失、源副本不同、未知归档、过期或错误 preflight 都不能走 absence 路径。失败报告增加 `failure.stage`、仓库相对 `failure.path`、`errno` 和可移植 `osPath`，不输出本机绝对路径。

所有 helper 都要求：路径组件无符号链接、普通文件、单一 hard link、当前用户或 root 所有、无 group/other 写权限、正确本机 ELF64 架构。提权前保存 device/inode/size/hash；提权子进程以 `O_NOFOLLOW` 打开并再次验证，仅对该 FD 设置 root:root 4755，再读回确认相同身份与字节。helper 配置成功不表示产品运行或 sandbox 验收成功。

`desktop-session.py` 在一个任务目录内创建私有 XDG_DATA_HOME、XDG_CONFIG_HOME、XDG_CACHE_HOME、XDG_RUNTIME_DIR 和 keyring control 目录。HOME 保持原义和原值，CODEX_HOME 不被改写或借作任务变量。外层不继承现有 D-Bus session；`xvfb-run` 与 `dbus-run-session` 创建该任务的 DISPLAY、Xauthority 和总线，前台 gnome-keyring 以随机一次性密码解锁，密码不进入 argv 或报告。

同一会话先运行原 M0 storage probe，要求真实安全 backend、加密往返与 Electron ABI SQLite 加载通过，拒绝 basic_text。随后运行 M5 驱动的共享 validator，直到所有产品阶段完成后关闭该 keyring。程序不主动选择 `--password-store`，不访问用户 keyring，不使用 `--no-sandbox`。Linux 分支要求显式 `PRODUCT_PHASE=m5`，完整最终结果另以 `m5-gate.json` 绑定正常收尾证据。

wrapper 拒绝没有当轮真实证明的 userns/AppArmor 状态，不删除检查或伪造 active。完整 Ubuntu 24.04 产品能力、超时和分离进程组的取消传播仍须通过原生 job 验收，不能把退出码代替全部子进程回收证据。

Linux 产品的每个 Electron launch 显式传 `chromiumSandbox:true`，避免 Playwright 1.60 默认添加 `--no-sandbox`。保存 application 和 actor 身份后，`m4/product/support.mjs` 独立采集原始 `ChildProcess.spawnargs` 与限时 Electron CommandLine 六开关读回；任何缺失、截断、超时、PID 不同或禁用开关均失败且保留证据供清理。`/proc` 是补充观察，空 flags 不说明原始启动安全。历史 run 的旧启动条件及最终 FAIL 保留在评审中，不改写归档证据；这也不把既有 UI `sandbox:false` 声称为已沙箱化。

第二轮 `47098603985` 的 ARM64 首个 lease 失败于内核附加路径核对，未知状态被保留，随后 shared 正确拒绝 preexisting file。源码核验确认 parser 4.0.1 与 kernel 7.0 可将 attachment 显示为 `<unknown>`；当前合同通过单次编译固定文本、同字节 binary add-only load、内核 profile SHA 与原文本/文件身份/revision 绑定解决，不能只凭 `<unknown>` 或名称认领策略。失败保留 before/after 内核白名单字段。Firefox 152 的 `-contentproc` 也用于 GPU/RDD/socket 等辅助进程，当前仅 terminal type `tab` 可作网页内容样本。沙箱观察先存有界内核/角色证据再断言，保留被过滤后代及失败样本，拒绝原始 argv/环境值外泄。官方源码与明确边界见 [research](research/README.md)；这些修正仍需新一轮原生验收。

## 原生 CI 执行顺序

1. 在明确的临时 GitHub-hosted runner job 安装系统包。22.04 使用 `libgtk-3-0 libasound2`；24.04 使用对应 `libgtk-3-0t64 libasound2t64`。共同依赖包括编译工具、Xvfb/xauth、dbus-x11、gnome-keyring、gdbus、libsecret、NSS 与 GBM。当前主机不执行这些安装。
2. 用未修改的 M0 工具准备精确 Node 22.23.5、Electron 33.4.11、Electron ABI 130 SQLite，形成准备 receipt。显式准备私有 Electron helper；再次校验后，在一个私有桌面/keyring 会话中完成后续阶段。
3. Linux 产品 runner 完成正常隔离构建，保留 native module guard。对实际 unpacked Electron helper 配置、验证，再执行产品 smoke 和真实 storage/component；不得让重装或打包复制覆盖已确认权限。
4. 通过 fresh system route 下载两引擎并封存原始 cache。每轮普通/共享矩阵复制后，验证原版 Chromium 完整清单和明确的 helper/absence 合同；helper 确实分发时配置该 helper，否则只准进入已证明前提的 userns 路线。ARM64 仍先取得真实 scoped lease，随后才启动产品。
5. 优先用已验证scoped profile让现有生产代码直接保持sandbox，按已保存 PID/start读取 owned主进程/浏览器argv与AppArmor label，任何 `--no-sandbox`、disable-setuid-sandbox或disable-seccomp-filter-sandbox均拒绝。若正常条件仍发生退化，再单独提出生产改动；不在本准备任务中修改业务。结合独立sandbox状态证明，不把主进程的单个Seccomp字段当作所有renderer的confinement证明。
6. 普通22项、共享9项、组件7项及既有产品 candidate/engine hashes、pageErrors、owned identity/port cleanup 门禁继续保留；源码、工具链与执行环境必须是同一候选。AppImage、最低 OS 与未知设备验证另列。

未来明确 CI 中的只读 helper 示例（先 inspect，审查报告后再由 workflow 明确选择 apply）：

```text
python scripts/xray-cross-platform/m5/linux/sandbox-helpers.py --role private-electron --target linux-x64 --electron-report <M0-runtime.json> --output <task-evidence>/private-helper.json
python scripts/xray-cross-platform/m5/linux/sandbox-helpers.py --role packaged-electron --target linux-x64 --electron-report <M0-runtime.json> --product-candidate <candidate.json> --output <task-evidence>/product-helper.json
python scripts/xray-cross-platform/m5/linux/sandbox-helpers.py --role copied-chromium --target linux-x64 --engine-cache <fresh-owned-cache> --copied-user-data <new-run/userData> --preflight <same-run-sandbox-preflight.json> --output <task-evidence>/browser-helper.json
```

正常 job 使用 `m5/run-linux-ci.py session` 进入同一私有会话。其内部 session CLI 为：

```text
python scripts/xray-cross-platform/m5/linux/desktop-session.py --target linux-x64 --electron <pinned-private-electron> --sqlite-module <private-Electron-ABI-SQLite> --runtime-report <M0-runtime.json> --output <task-evidence>/desktop-session.json
```

当前阶段只验证 helper 的路径/摘要拒绝规则、环境隔离与静态结构，不声称这些命令已在两个 Linux 原生 runner 成功执行。
