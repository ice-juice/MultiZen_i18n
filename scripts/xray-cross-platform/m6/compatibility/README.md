# M6 / T14 应用包升级、回退与平台关闭

2026-12-10 更新：Windows 历史候选 `3f4d71b` 的 run `47336918971` 已完成同 job A/B/A、B/D/B 和手动 NSIS A/B/A/B，并保留原包通过独立复核；最新候选仍须重新验收。入口与当前状态见 [Windows M6 验收](../windows-acceptance.md)。下文保留最初设计与阶段记录，不能把历史“尚未执行”描述当成最新状态；机器可读设计见 `contract.json`，只读核验见 `source-audit.json`。

macOS 13 仍是保留目标，目前列为待验，后续使用真实机器补充验证。本计划不把首版最低 macOS 提高到 15，也不以较新系统的 CI 结果代替 macOS 13 证据。

计划基线本地提交为 `47a84bde5b8dc83344e857e4aae5f9ca5b555e57`；只读查询得到远端 main 为 `6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee`。它们使用不同 Git 对象格式，不能通过相同短 SHA 推断相同内容。既有计划记录将两者对应；本轮对真正运行时代码另作了内容比较。

## 已核实的旧包和持久化边界

原项目交付目录存在真实 Windows 0.4.6 安装包及其历史构建、载荷验证和发布记录。安装包 SHA256 为 `ac13559cc7088c297c42640d89fcd1fee0180d3b00d9d22088ee741fe30bfd26`。独立历史 unpacked 的主程序和 app.asar 分别为 `4e0311e07df2ccbf95e4f57717f477a2bcd25505128c9f0dc738fb5a172e432c`、`064d66bf4076f35f18bf2ef5c51c0aa1409a25f4b23b854376e94f8006822e4b`；本轮从现存文件重算并比对，未启动它们。

历史 receipt 的真实 runtimeSourceCommit 是 `a9175036f4db3a36d2481885b75cf16256e20ff1`。它与计划基线在 `apps/desktop/src`、`packages`、桌面 package.json、yarn.lock、Xray 资源范围的 Git diff 为空。0.4.6 的历史载荷记录已验证旧 core/host、原生 SQLite 和 Electron 33.4.11，但明确没有 GUI、安装或升级测试。这一包可作为 Windows A；不能把已有静态验证当成 M6 已通过。

ProfileManager、ProxyCatalogStore、VlessCatalog、XrayInstanceStore、SettingsStore、网络 schema 和 proxySecrets 在计划基线与当前审查工作树中一致：

- 节点位于同一 `proxy_catalog`，secret 由 Electron safeStorage 加密；公开摘要不返回 UUID/密码。
- 实例持久化 id、name、proxyId、revision、enabled；正常关闭停止运行进程，不清除 enabled 意图；恢复逐项尝试 enabled 实例。
- 环境 `network_config` 仍是 version 1，已有 direct、app、profile、xray、chain 及稳定引用；应用设置保留 appProxyMode/appXrayInstanceId。
- ProfileManager 使用 WAL；检测旧网络列缺失时会用 VACUUM INTO 建立迁移备份。只复制一个仍在使用的 DB 文件不构成完整持久化证据。
- 系统加密不可用或 Linux `basic_text` 都拒绝，不存在可接受的明文替代。跨平台复制密文不属于本验收。

这些是源码证据，仍需两个真实应用包对同一任务数据依次启动并进行真实认证请求，才能证明兼容。

## 两个真实应用包的执行契约

A 是完整旧包；B 是通过当前产物验证的完整候选。记录两者真实 source history、app.asar/主程序/core/host/manifest 摘要和签名，要求 A 与 B 的 app.asar 确实不同。使用同一宿主 OS、用户、加密服务和独立 userData，顺序启动 A → B → A；禁止用候选改 version 字符串冒充旧版，禁止混装资源、改 DB、替换私有 IPC、或者阶段间恢复旧 DB 来假扮回退成功。

每次启动核验 `app.isPackaged`、`process.execPath`、userData/sessionData。通过公开 IPC 读取稳定字段及保存的路由，采用受控 VLESS 节点和认证 SOCKS5 出口向受控 HTTPS geo 端点发起真实请求，证明持久化密文仍可解且凭据正确。服务端 UUID/密码只存在于任务夹具内存，报告保存计数/结果/摘要而不暴露它们。普通代理路由作为独立健康对照。

每次切换前先释放临时请求租约，再正常关闭应用；独立确认已保存的应用、host、core PID/启动身份停止和入口端口可重新独占绑定。保持 enabled=true，让下一包真实恢复；不要用 disable 清除需要检验的恢复意图。原包字节在整个链路前后只读复核，任何阶段失败立即保留当前状态和错误证据，不能恢复快照后继续计作通过。

旧 Windows 包只有 schema1 manifest 和旧 host CLI，没有新 host inspect。M6 必须单独识别并记录旧 manifest；可复用新版只读 verifier 的显式 legacy 分支与独立可信 OS observer。不能降低 M4 的 schema2 要求，也不能向旧应用替换一个新宿主来取得观测能力。

## 最小原生场景

Windows x64 可使用现存 A：A 通过 IPC 保存一个受控节点、一个 enabled 实例、一个 disabled 实例、认证普通代理，以及 xray/chain/app/普通代理环境选择。A、B、回退 A 每阶段都要成功通过真实受控认证链路，节点/实例/revision/保存引用不丢失；运行 generation 每次冷启动都应更新。

旧源码仅在 Windows x64 支持 Xray。macOS/Linux 的 A 阶段能保存加密节点、disabled 实例和普通代理，但不应强行创建 ready Xray 路由：ProfileManager 保存此类路由时会校验实例就绪。正确流程是 A → B → A → B：B 首次启用实例并通过公开接口保存 xray/chain/app 选择；回退 A 保留它们和 enabled=true，但 Xray 的预检返回 `XRAY_PLATFORM_UNSUPPORTED`，相关路由按旧接口语义返回不可用/未就绪，不能变成 direct；普通认证代理继续工作。再次启动 B 并认证成功，才能证明旧平台拒绝期间也没有破坏原密文与恢复意图。全程只用这两个真实包，额外一次 B 启动不引入假版本。

平台“unsupported”和发行配置“disabled”是两个独立场景。当前 `XRAY_DISABLED_PLATFORMS` 是编译期空常量，主进程能力、启动与恢复共享它，环境变量不能覆盖。因此还需由明确审阅的发行配置构建完整 D 包，仅排除原生目标平台，执行 B → D → B。D 要保留节点、enabled 和路由选择，能力/预检/启用/恢复明确拒绝，普通代理仍工作。不能删除资源、破坏 manifest 或在 renderer 隐藏按钮来替代发行开关验收。本次未修改该生产配置或构建 D。

## 可复用的入口及当前障碍

M4 的真实 Playwright Electron 启动、隔离路径核验、公共 `window.multizen.xray/network/profiles/settings` IPC、受控 VLESS peer、认证代理 fixture、当前 host 的只读进程 inspect 和失败关闭判据可复用。最小兼容性场景先用真实应用 `network.testSaved` 和控制端点完成，避免每次复制和启动双浏览器；这部分结果不额外声称浏览器或安装器已通过。已有两个浏览器的产品矩阵可作为相同候选的独立证据。

当前需解决的具体输入：

1. Windows 旧包存在于显式原项目交付目录，未把大型本机旧包上传到 CI。CI 已从确切旧源码成功构建完整 A；兼容性必须在执行 B 的同一 job 再次构建，不能使用其他 run 的临时路径或报告代替包。
2. 没有发现与该基线绑定的现成 macOS/Linux 包。需要在原生 runner 从真正旧源码、旧 lockfile 和隔离依赖构建 A。旧公共 builder 配置固定 Electron 33.2.0，而已交付 Windows 0.4.6 使用 33.4.11；应显式选择并记录历史交付版本 33.4.11，单独构建对应 native modules。当前 schema2 packaging hooks 不能原样用于旧源码。
3. macOS 旧源码的签名配置注释不是实际签名证据。A 的独立包装必须验证完整应用与内层原生模块，记录 ad-hoc 与正式签名边界；不能通过更换 appId/产品名制造新的加密身份来规避旧凭据读取。加密服务交互若失败或等待系统授权，必须记录确切有界阶段，不伪称密文损坏或跳过系统加密。
4. D 需要真实构建的显式发行策略变体及独立源码/补丁/产物绑定，目前不存在。
5. A 与当前 B 均声明 version 0.4.6。不同真实源码和 app.asar 可以验证“应用包切换的数据兼容性”，但不能证明安装器的版本比较、降级提示或未来自动更新行为。既有 Windows 安装测试拒绝已有注册安装，不能原样冒充升级用例。真正安装器升级/回退需独立的一次性宿主场景及正式版本决策。

建议先交付 Windows A → B → A 的可运行小入口及产物证明，再加入 macOS 原生旧包构建和 unsupported 回退路径，随后接入 Linux 与 D 策略变体。所有通过结果绑定同一确切 B 候选；同一可执行文件不能仅因文件名不同被算作两个版本。

重做只读审查可运行：

```sh
node scripts/xray-cross-platform/m6/compatibility/audit-source.mjs --baseline-workspace <原项目根目录>
```

此命令只读取固定源码与历史构建产物，并更新本目录审查报告；不会运行产品、安装器或读取真实 userData。

## 已实现但未执行完整包的 Windows 入口

`inputs.mjs` 对完整包读取主程序、app.asar、实际 main bundle、core/host、manifest 和 SQLite 摘要，拒绝仅更改 version 的伪升级。已有历史 unpacked 已完成只读绑定，输入位于本目录忽略的 `.runtime/inputs/windows-historical-baseline.json`，状态为 `BOUND_NOT_EXECUTED`。这个本机输入只用于评审/明确路径；CI 优先使用真正旧源码构建 A，不将大型本机旧包提交到 Git，也不为验收新发 Release。

CI 先取得包含确切旧基线的 checkout，运行：

```sh
node scripts/xray-cross-platform/m6/compatibility/prepare-windows-baseline.mjs --source-checkout <真实基线checkout> --source-ref 6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee --output scripts/xray-cross-platform/m6/compatibility/.runtime/ci/baseline-build.json
node scripts/xray-cross-platform/m6/compatibility/inputs.mjs --role candidate --executable <已通过Windows原生门禁的完整B主程序> --receipt <同一B的M4-candidate.json> --output scripts/xray-cross-platform/m6/compatibility/.runtime/ci/candidate-input.json
node scripts/xray-cross-platform/m6/compatibility/run-windows-roundtrip.mjs --baseline scripts/xray-cross-platform/m6/compatibility/.runtime/ci/baseline-input.json --candidate scripts/xray-cross-platform/m6/compatibility/.runtime/ci/candidate-input.json --output scripts/xray-cross-platform/m6/compatibility/evidence/windows-roundtrip.json
```

准备器仅允许一次性 GitHub Windows x64 runner，校验 Node 22.23.5/Yarn 4.5.0 和真正基线 Git 对象，导出到新私有目录、锁定安装依赖，执行该基线原有 Xray/主应用/私有 package-stage 构建脚本。Electron 33.4.11/native modules 只在导出的私有目录准备，主 checkout 不构建。所有原跟踪源码在构建后重新比对；生成 `PASS_BASELINE_SOURCE_PACKAGE` 仅表示真实旧源码包已准备，不能算兼容性通过。`--core-input` 可复用与旧 manifest 精确 SHA 相同的 core 字节；不会复用当前 host 或改变旧源码/version。原生构建证据见下文。

## 独立 Windows 基线准备 CI

新增 [xray-compatibility.yml](../../../../.github/workflows/xray-compatibility.yml) 只运行 Windows 真实基线 A 准备和纯输入检查。它使用只读 `contents: read` 权限、SHA256 checkout 和固定 Node 22.23.5/Yarn 4.5.0；`baseline-ci.mjs fetch` 只取得上述 `BASELINE_REMOTE` 精确对象，禁止写 FETCH_HEAD、更新远端映射或 pruning，并在 fetch 前后核对 HEAD 与所有 refs。鉴权只传给该子进程环境，不写到 Git 配置、命令参数或日志。当前主 checkout 的依赖只用于只读产物检查和纯测试，完整旧版仍在独立源码导出树构建。

入口明确检查 `GITHUB_ACTIONS=true`、`RUNNER_OS=Windows`、`RUNNER_ENVIRONMENT=github-hosted`、`RUNNER_ARCH=X64`，同时检查 Node win32/x64、原生 CPU x86_64/AMD64、Windows AMD64 进程环境、CI run/attempt/source 身份与当前 checkout。自托管、ARM 仿真和 WOW64 均不能进入完整构建。

旧 package-stage 的 UUID 和归属检查保持原样。导出父目录为 `RUNNER_TEMP/m6-<随机6字符>/s`，每次独立创建并以 run/attempt/source/nonce 所有权标记绑定；检查每一级路径，不接受 symlink/junction 或标记变化，也不递归删除既有目录。

固定 hosted checkout 前缀 `D:\a\MultiZen_i18n\MultiZen_i18n`、临时目录 `D:\a\_temp` 的路径模型见 [windows-path-model.json](windows-path-model.json)。下列数字为 Windows UTF-16 长度，不含结尾 NUL：

| 代表路径 | 原嵌套导出 | 短目录导出 |
| --- | ---: | ---: |
| 依赖文件暂存路径（嵌套 SDK/AJV） | 339 | 218 |
| 最终 unpacked SQLite `.node` | 330 | 209 |
| SQLite 编译对象路径保守模型 | 334 | 213 |
| 最终 unpacked Camoufox 嵌套 `diagnostics-channel.js` | 361 | 240 |

该模型不代替真实旧 lockfile 的完整依赖清单；编译对象仅是保守长度示例，原构建实际安装 SQLite prebuild。CI 会先检查全部导出源码，再于 native 准备及 package-stage 前扫描实际私有依赖树，补入尚未生成的 SQLite binding，并检查生成的 out/resources 暂存与外置资源路径。任何最大值超过 240 都拒绝继续，结果写入 `baseline-build.json`。

第二轮托管基线 CI `47119070217` 已通过 17 项纯检查、源码导出、锁定依赖安装与私有 Electron 下载；在 native SQLite 准备前，完整依赖投影检测到 255 字符路径并正确停止。过长项为 Camoufox 嵌套的 `diagnostics-channel-browser.d.ts.map`，旧 YAML 的 `!**/*.map` 实际排除它，锁定打包器还默认排除 `.d.ts`；原模型把暂存文件错误地全部投影到了最终 unpacked。修订仅对最终载荷应用这两类已验证排除，源码和 robocopy 暂存仍完整计数，并记录未过滤最大值。应用前核对旧配置与 app-builder-lib 25.1.8 三份文件选择实现的固定 SHA256，构建门禁再次核对它们未变。真实保留的 `diagnostics-channel.js` 在原 `m6a-` 目录仍为 241，因此前缀同时缩短为 `m6-`，变为 240；未修改基线源码、lock、36 位 UUID 或 240 上限。新的真实 A 构建仍待托管 CI 重跑。

第三轮 `47127925255` 已通过 18 项纯检查、两次 240 字符路径门槛、Node SQLite、旧 Xray 和旧应用构建；最终原 package-stage 在复制 `xray.exe` 时返回 `EBUSY`。锁定的 25.1.8 会把父、子配置的 extraResources 数组合并，两份相同资源映射到同一输出，并发 `copyFile` 会发生 Windows 共享冲突。[本机真实打包器复制夹具](evidence/local/baseline-copy-race.json) 中，4 个文件工作线程三次均复现相同错误，1 个线程三次成功且摘要完全相同。准备器仅向原 package-stage 子 Node 及其 builder 后代传入 `UV_THREADPOOL_SIZE=1`，其他步骤与宿主环境不变；receipt/gate 记录检查该设置。旧源码、配置、资源内容、lock 与上限均不修改，不忽略复制错误，不自动重试。此夹具未构建或运行完整 A；下一轮托管 CI 仍需完成真正打包。

第四轮原生 CI `47132627806`（验证代码 `bdaee323…`，真实旧源码仍为 `6ff86bcc…`）已通过全部 8 个构建步骤和 6 项门禁，状态为 `PASS_BASELINE_SOURCE_PACKAGE_PREPARATION`。A 的真实 main SHA256 为 `89036ffeaa6175910f37bde78f099e55cc9f67929fa056fe437a246b39fdd1d7`，与历史原版完全一致；app.asar 为 `59366bf0f893f938d39ee70f84fa5850cb7a7968b71bbf912e6e06be6386184d`。该报告仍声明 `compatibilityResult=NOT_EXECUTED`，不代表 A/B/A 已通过。

上传前先验证完整证据白名单：单份 JSON 最多 2 MiB、日志最多 1 MiB、证据输入总计最多 16 MiB，再加有界索引。成功与失败命令都会保存有界日志；截断会明确标注并保留首尾。只复制这些文件到专用上传目录，禁止上传源码 zip、旧包、缓存或整个 `.runtime`。上传的 baseline-input 内含该次 runner 临时包路径，不能拿到其他任务直接当可用包。

该工作流的构建报告成功只表示 `PASS_BASELINE_SOURCE_PACKAGE`，所有索引均声明 `compatibilityResult=NOT_EXECUTED`。真实 A → B → A 后续必须和当前 Windows B 的完整构建、原生门禁位于同一 job，并核对确切 B；不得拼接其他 run 的候选包或 PASS 报告。

首轮托管 CI `47098604013` 已通过原生环境、验证源码冻结和精确基线 fetch；纯检查为 12/17，五项均因系统 TEMP 的 `RUNNER~1` 短名与规范路径不同而被拒绝，完整 A 构建尚未开始。修复仅在 `mkdtemp` 新建测试夹具后取 `realpath`，生产 `noLinks`、junction 拒绝与门槛不变。本机使用真实 NTFS 8.3 别名作为子进程 TEMP/TMP 重跑三套纯检查，17/17 通过，并另证实原生产校验仍拒绝该短名；[回归记录](evidence/local/temp-alias-regression.json) 明确不是托管 CI 通过。仍需下一轮原生 CI 构建真实 A，完整兼容性保持 `NOT_EXECUTED`。

可导入证据保留两种独立来源：`environment.json` 在依赖安装前冻结当前验证代码的 `sourceCommit=GITHUB_SHA`、仓库相对路径到 SHA256 的 `sourceSha256` 表、`platformKey=win32-x64`、`runId` 和 `runAttempt`；`baseline-build.json.sourceCommit` 始终是旧版 `6ff86…`。`gate.json` 使用当前验证提交作为 `sourceCommit`，另列 `baselineSourceCommit`、旧包完整摘要、绑定输入/构建报告 SHA 和六项检查；只有验证源码及旧源码未改、同次 fetch、纯检查、完整包绑定和有界构建日志均成立，才返回 `PASS_BASELINE_SOURCE_PACKAGE_PREPARATION`。它的 `candidateB=null`，`compatibilityResult=NOT_EXECUTED`。artifact 名为 `xray-m6-baseline-win32-x64-<attempt>`。

往返入口为 A-create、B-upgrade-data、A-rollback-data 三个串行阶段，每次真实执行 preflight/公共 IPC、比较稳定字段，并用 xray/chain/app/ordinary 四种已保存线路请求受控 HTTPS geo。VLESS peer 与认证 SOCKS5 的独立计数证明旧密文实际可用，普通线路作为对照。每阶段保留真实 PID/start/父链/可执行路径、关闭后端口可用和独立 peer/sentinel 存活证据。数据目录只首次创建，之后不恢复快照、不写 DB；关闭失败或未知身份不会计为通过。

输入/验收 oracle、源码导出保护、小 ASAR、原生宿主限制、junction、短路径投影、精确 fetch 的 refs 保持及证据边界已有本机自动检查；完整 A/B/A 仍待同 job 重新构建真实 A，并消费该次通过 Windows 原生门禁的 B 进行执行。

## Windows 同 job A/B/A 接入

[roundtrip-contract.json](roundtrip-contract.json) 及 `roundtrip-ci.mjs` 接入现有 `xray-product.yml` 的 Windows 分支。M6 验证源码与当前 CI 身份在安装依赖前冻结；只有该 job 的 M4 `PASS_PRODUCT_AND_NSIS_INSTALLATION`、14 项检查、普通 22 项、共享 9 项全部成功，才进入 A 准备。B 必须同时等于 NSIS 安装报告和两份矩阵选择的实际安装路径，不能拿源 unpacked 路径或另一安装副本替代。wrapper 重算安装器摘要、完整 B 目录清单及完整包关键摘要，并冻结 M4 receipt 的原始字节。

GitHub token 仅出现在固定旧对象 fetch 步骤；构建与应用命令子进程剥离 GitHub、Actions、registry token 和 Git 注入配置。A 在本 job 从固定旧源码重建，通过独立准备门禁后才运行既有公开 IPC 的 A-create → B-upgrade-data → A-rollback-data。用户数据目录只创建一次，三阶段共 12 次真实受控线路请求；原包不修改，不恢复数据库快照，也不重放未知结果操作。

`inspect-package-tree.py` 只复用现有 Windows NSIS verifier 的只读完整目录清单算法，分别核对 A 和实际已安装 B 的执行前后内容。阶段期间保留既有 PID/start、端口和独立 peer/sentinel 证据；结束后另由 B 的可信只读 observer 核对 peer 的已保存身份停止。只有完整包、持久化数据、真实凭据链路和独立清理均成立，最终 gate 才能给出 `PASS_APPLICATION_PACKAGE_ROUNDTRIP`；未进入执行或任一检查失败分别保留 `NOT_EXECUTED` / `FAIL`。

新 artifact 为 `xray-m6-roundtrip-win32-x64-<attempt>`，根目录是当前验证身份与同 job 门禁，`baseline/` 保留真实旧源包准备证据。仅上传有界 JSON/log，禁止上传包、userData、凭据或生成代码。Windows 外的矩阵不进入这些步骤；现有 M4 runner、产品测试入口、参数及 45 分钟 job 预算不变。本同 job 链尚待首次托管执行；两包均为 0.4.6，只验应用包与数据往返，不验安装器语义版本升级/降级。
