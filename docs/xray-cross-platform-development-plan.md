# Xray 跨平台开发方案

日期：2026-12-04。基线：本地 `47a84bd` / 远端 `6ff86bc`。状态：M0–M5在各自已记录候选和环境范围内通过，M0方案修订完成；M6正在实施与原生验证，尚无同一最终候选五平台完整发行验收。当前证据与阶段状态见 [实施工作包](../scripts/xray-cross-platform/README.md)。

M0 最终修正：CI #7 四个 POSIX 目标全部通过监管、HTTP UDS独占入口、系统加密及SQLite门禁，两Mac还通过签名顺序实验，Windows宿主基线通过。官方TCP端口复用、SOCKS不支持UDS及官方freedom的FIN限制已据实纳入设计。证据与边界见 [M0 结果记录](../scripts/xray-cross-platform/m0/RESULTS.md)。

需求与决策依据：[需求评估](xray-cross-platform-requirements-review.md)。原始输入：[方案 A](xray-cross-platform-plan.md)。本文以 A′ 为实施路线：官方 core、现有 Windows 宿主、原生 POSIX 宿主，保持共享实例与路由语义。M0 新增的独占 TCP/私有 HTTP UDS 设计与最终门禁一并冻结。

## 1. 交付边界

本期完成 macOS arm64/x64、Linux x64/arm64 的内置 Xray，持续回归 Windows x64。先交付 macOS arm64 完整链路，其余平台随后按同一标准验收。没有原生运行证据的平台只能标“候选”，不能通过模拟进程、交叉编译或另一架构报告代验。

不新增数据库表或迁移：继续使用 `proxy_catalog`、`xray_instances`、`ProfileNetwork` 的既有结构。VLESS UUID 保持系统加密，revision 冲突处理、保存引用、enabled 恢复意图及 generation 失效规则均保留。

两层结果分别记录：

- 内核/宿主层：正确资产可执行、配置有效、监听归属和进程回收通过。
- 产品层：实际安装产物、系统凭据、双浏览器、程序代理、链式代理、更新下载、升级与退出通过。

只有产品层通过才开放对应平台的正式支持标记。首次安装浏览器内核可能仍需既有下载流程；“无需首启下载”仅针对包内 Xray。

## 2. 组件职责与接口

| 组件 | 拟议职责 | 与现有系统的关系 |
| --- | --- | --- |
| `XrayPlatform` | 显式 platform/arch 支持表，路径与环境白名单，开发/发行资源定位 | 从 `VlessRuntimeService` 提取平台分支 |
| `XrayAssetVerifier` | 清单 schema、文件摘要、格式/架构、权限和路径边界检查 | 替换当前只读取 PE machine 的逻辑 |
| `XrayProcessAdapter` | 统一启动、配置测试、就绪协议、终止升级、生命周期结果 | Windows 调用原宿主；POSIX 调用原生宿主 |
| POSIX `xray-host` | 启动官方 core、独占回环 TCP 入口、透明转发至私有 HTTP UDS、配置管道、进程监管 | 不实现 VLESS 或 HTTP/SOCKS 解析，复用业务层既有 HTTP CONNECT |
| `VlessRuntimeService` | 实例串行转换、启动并发、代次、租约、恢复与通知 | 保留现有业务接口与行为 |
| 平台能力查询 | 返回平台支持/关闭状态和无敏感信息的原因 | 新增轻量 IPC，页面据此控制运行入口 |
| 准备/打包/验收脚本 | 目标资产准备、签名、清单封装、最终产物检查 | 所有平台入口共用，避免各自漏步骤 |

以上新增名称是规划，不表示这些文件已存在。仅在上述职责确有需要时拆文件，不构建泛化进程框架。

`preflight / enable / disable / restart / acquire / states / restore / closeAll` 保持调用语义。成功预检保留原字段，并统一 `platform` 为 `win32-x64` 等平台键；相关 preload、renderer 类型与测试同时修改，不依赖过去的 `windows-x64` 文本。

拟新增 `xray:capabilities`，返回 `platformKey`、`availability: supported | unsupported | disabled`、可选 `reasonCode`。它不执行网络请求或启动 core。页面预检状态另用 `unchecked / checking / passed / failed` 表达；supported 不能冒充已经通过完整性或密钥检查。每次真正启动仍执行必要预检。

## 3. 原生宿主与故障处理

### 3.0 M0 验证后冻结的入口设计

Windows 保持原 SOCKS TCP / Job Object 路线。POSIX 的候选为：现有浏览器/应用 SOCKS bridge → 既有 `openTunnel` 的 HTTP CONNECT → 原生 host 独占 TCP → 官方 core HTTP UDS → 原 VLESS 出站。`ProxyEndpoint` 已支持 `http`，数据库中的 VLESS 节点和实例不改类型；运行时的真实入口协议随 generation 保存并由 `inspect/acquire` 返回。浏览器侧 SOCKS bridge URL 不需要跟着改成 HTTP。

原因不是协议偏好：固定 core 在 custom sockopt 之后仍设 SO_REUSEPORT=1，PID/socket 归属不能证明独占；SOCKS 的 `Network()` 不声明 UNIX，不能创建 UDS worker。HTTP 入站明确支持 UNIX。原生 host 必须显式设置并读回 REUSEPORT=0，先占与后占两类外来 listener 都要被拒绝。不能在 UDS 后再藏一个可共绑的内部 SOCKS TCP listener。

私有 UDS 使用每代全新短目录（0700、当前 UID、路径无逗号），core socket 为0600，省略 port。core 配置写完后关闭其配置管道；应用到 host 的生命管道继续保留。每次 UDS connect 后、转发业务字节前验证 PID/UID 及本代 core 身份。先 fork gated core/guardian 并建立监管，再创建公共 TCP listener，避免其被子进程继承；接收后的客户端 FD 也不得流入 guardian/core。

本地 HTTP ready 使用固定 `allowTransparent:false` 配置，发送 origin-form `GET / HTTP/1.1`、数字回环 Host、Connection:close，校验预期400响应。锁定 core 在该分支不会 dispatch outbound；它是有意的本地协议检查，不把400作为用户线路故障。真正的 CONNECT 在写200后才 dispatch，不能仅凭200声称远端节点可用，仍需真实 payload 往返。

原生 relay 需要有界缓冲、非阻塞写、双向半关闭、连接上限、core 退出关闭入口及已有连接、取消和背压验证。Python 探针只证明可行性，不直接成为产品依赖。同版本官方 freedom 出站的基线对照已证明：现有 SOCKS/TCP、HTTP/TCP 和 HTTP/UDS 都不能在请求半关闭后透传目标依赖 EOF 才返回的响应；默认1秒后关闭。保留此限制，不修改官方 core 或延长超时伪装支持。relay 自身双向半关闭通过独立 UDS 子进程验证；M2 在 native relay 重测，M3–M5 另测实际 VLESS 与 HTTP/HTTPS/WS/WSS 业务，不能把局部通过放大为端到端 FIN 能力。

本小节已由M0最终原生报告冻结。以下采用 host TCP 所有权加 core UDS 身份契约；旧 core TCP 探针只提供监管机制证据，新拓扑必须独立验收。

### 3.1 协议

保持 Windows 当前外部调用：`XrayHost.exe <xrayPath> <parentPid> <port>`，stdin 为一行配置，stdout 首行 `{ "ready": true, "pid": N }`。POSIX 采用版本化协议，由适配器处理私有目录/UDS 路径准备与配置发送；`pid` 保留 core 身份含义，新增入口协议、实际端口及 host/guardian 身份，不能把 host PID 冒充 core PID。准备消息和最终 ready 区分，成功只发一条最终 ready，之后关闭/错误通过退出和受限错误码传递。M2 开工先冻结协议字段和输入上限，Windows 兼容分支单独测试。

输入按 UTF-8 **字节数**限制 64 KiB，读取过程中就限制长度；缺换行、超时、空输入、第二份配置均有明确处理。父级管道必须继续保留以监听生命周期，不能把“配置发送完”与“请求停止宿主”混为一件事。配置测试模式明确允许发送完后关闭输入。

子进程输出不携带原始配置进入日志；宿主 stdout 只承载协议。主进程限制消息长度、验证 PID 为正整数，并由宿主完成所有权检查；单纯收到 PID 或连接到端口不构成就绪。

兼容现有退出码 9 的重试行为，但限定其含义为已确认清理完成的端口冲突/就绪超时。配置错误、格式或摘要错误、权限错误、监管器初始化失败不得通过换端口循环重试。

### 3.2 Linux

推荐原生宿主直接 fork/exec Xray。子进程在 exec 前设置 `PR_SET_PDEATHSIG(SIGKILL)`，核对父 PID 并处理设置前父已死亡的竞态；exec 前后特权不变，不启动 setuid 程序。启动门禁应使监管尚未就绪的子进程不能开始代理服务。

core 拥有独立进程组；宿主监听应用管道关闭、应用身份变化和 SIGTERM/SIGINT/SIGHUP，主动关闭时终止其拥有的进程组并 waitpid 回收。Linux 父死亡信号主要保护直接子进程，不声称自动覆盖任意孙进程；固定 core 若新增衍生进程，必须扩展监管并重新验收。

公共监听由 host 自己创建：显式设置并读回 SO_REUSEPORT=0，核对 getsockname 的 IPv4 127.0.0.1/端口和 listen 成功。验收另通过 host socket inode 与 `/proc/<pid>/net/tcp` 的 LISTEN 状态交叉核对，并检查子进程未继承 listener。core 只监听私有 UDS，每条连接用 SO_PEERCRED 验证 PID/UID；子进程身份与 generation 绑定。不能只检查端口或同 UID，不能依赖系统装有 lsof，也不扫描或终止其他用户进程。身份查询受限或不确定时失败关闭。

### 3.3 macOS

单宿主不满足其自身被 SIGKILL 的回收要求。推荐同一原生二进制实现“宿主 + 独立 guardian”两种内部角色，guardian 位于 Xray 进程组之外。

- guardian 在释放 core 的启动门禁前完成对应用和宿主的退出监测；通过私有管道与宿主握手，避免“先开始代理、后建立守护”的窗口。
- 宿主死亡时 guardian 清理拥有的 Xray 组；guardian 死亡时仍活着的宿主停止 core 并报错；应用死亡时任一存活监管者负责清理。
- `kqueue/EVFILT_PROC/NOTE_EXIT` 用于退出通知，配合进程身份和启动门禁；不能把 kqueue 描述成内核自动级联杀进程。
- host 持有独占 TCP listener，验收用 libproc 核对 host 归属及 core/guardian 无继承副本；core 的 UDS 每连接使用 LOCAL_PEERPID 与 getpeereid 验证 PID/UID。生产宿主不依赖 lsof；仅基线探针若使用 lsof，须固定绝对路径、参数、超时和输出上限。
- guardian 不接收 UUID/完整配置；无关描述符设置 close-on-exec，避免 Xray 意外继承应用生命管道导致 EOF 不发生。

M0 已在两种 macOS 架构证明原生监管与独立 guardian 机制。M2 必须把该机制与新 TCP/UDS relay 集成后重跑完整故障矩阵；不能直接把旧拓扑的通过数量算给生产实现。

### 3.4 关闭、竞态与预算

建议预算：配置测试 5 秒；单次监听就绪 10 秒；所有启动尝试共 30 秒且最多 5 次；协作停止 2 秒后升级终止；强杀故障后的进程和端口回收上限初设 5 秒。M0 在指定机器上复核并冻结，记录中位数、P95 和最大值，不承诺尚无证据的 500ms。

现有 `stop()` 仅在 2 秒后 `host.kill()` 并继续等退出，POSIX 不能照搬为可靠的硬终止。适配器必须等待 core、宿主、guardian 及拥有监听消失；超时返回清理失败，不伪装 stopped，也不无界挂住 `closeAll()`。启动失败的下一次尝试必须发生在上一次清理确认之后。

每次实例拥有 generation 和进程身份记录。PID 复用、旧完成回调、新旧实例同时退出均不得操作另一代次。禁止按程序名清理。应用与全部 guardian 同时被强杀的组合故障不在本期用户态保证内，详见需求评估第 5 节。

配置 `-test` 进程也经同一有界进程适配器监管，避免主程序在配置校验中退出时留下未纳管进程。

## 4. 资产清单、完整性与构建

### 4.1 两种清单

源 `resources/xray/manifest.json` 升为 schema v2，进入版本控制：`version`、`assets[platformKey]`、下载 URL、`archiveSha256`、`upstreamExecutableSha256`、可执行名称、源码与许可证信息。所有摘要必须是完整合法值，不能提交示例占位符。升级或新增平台时独立核对官方发布与 `.dgst`，普通构建只读它。

发行包 `xray/manifest.runtime.json` 由构建生成：schema 版本、平台键、core 版本、core 与宿主的最终名称/摘要、宿主协议版本、源提交、签名模式。只包含当前目标，不复制开发清单、C 源码、临时下载文件和其他平台 exe。开发运行也使用 prepare 输出的同构运行时清单。

Windows 兼容读取旧 `manifest.json + host-integrity.json` 可保留一个发行周期，必须仅在**不存在 v2 清单且平台为 Windows x64**时进入。v2 存在但错误时直接拒绝，禁止悄悄回退绕开校验。新包统一生成 v2。

### 4.2 准备流水线

1. 打包器传明确的 target platform/arch，选择固定资产；不得以构建 Node 的 `process.arch` 推断交叉目标。
2. 缓存按 core 版本、平台架构及 archive 摘要隔离；每次使用都核验。下载有超时和有限重试，失败不降级其他版本。
3. 解压至任务 staging，只接收预期内核文件，拒绝越界路径、非预期符号链接和重复冲突；同时核对 archive 与原始可执行摘要。
4. 编译目标平台宿主，检查格式、架构及最小系统兼容性。默认每个目标使用对应原生构建机；交叉编译不能代替原生测试。
5. POSIX 设置 0755；校验包内路径在资源根下，不在用户可随意写入的共享缓存里执行宿主。
6. 按签名策略生成最终运行时清单，再复制明确文件名单。资源来自隔离 staging，不向正在运行的应用目录覆盖文件。
7. 最终产物解包/挂载后再次校验清单、权限、架构和运行。AppImage 使用真实挂载路径测试，不能只在源码目录启动。

`prepare-xray.mjs` 保留为统一入口并参数化。所有 `build:win`、`build:win:publish`、`package:win:*`、`build:mac*`、`build:linux*` 及开发准备流程均接入同一契约；重复调用应命中已验证缓存，但不能略过产物检查。

### 4.3 格式与权限验证

| 格式 | 必须检查 |
| --- | --- |
| PE x64 | 文件边界、MZ、e_lfanew 合法范围、PE signature、machine=0x8664；不只读取一个 machine 值 |
| Mach-O | 读取真实字节 magic 与端序、64 位头、cputype 与目标一致；首期仅接收锁定资产的 thin 格式，fat/universal 必须有独立切片策略才接受 |
| ELF | magic、EI_CLASS=64、数据端序、头长度、e_machine、合法可执行类型；检查解释器/动态库及最低系统要求 |

core 与原生宿主都检查。文件截断、架构不符、不可执行、noexec 挂载等必须有负向验收；它们与远端节点连接失败分开记录。

### 4.4 macOS 签名顺序

签名路线分为 ad-hoc 功能候选和 Developer ID 正式公证，两者不能混称。当前 builder 25.1.8 配置注释不构成实际签名证据；M0 确认定制签名 hook 或明确升级方案，不无边界升级整个工具链。

确定顺序：核验官方原始 core → 完成所有内层 Mach-O 的最终签名 → 对 core/host 最终字节取摘要 → 写运行时清单 → 签封外层应用 → 只读验证与打包。后续自动重签如果改变 core/host，必须重新走该顺序；不能在 `afterSign` 随意写 manifest 破坏封印。由一个签名流程负责，避免 builder 和手工签名重复处理。

不把 `codesign --deep --force` 作为正式签名设计。显式列出嵌套二进制与 entitlements，先签内层、后签外层；验收包括各二进制及 app 的签名验证、打包后真实启动。公证模式再校验 Gatekeeper、notarytool 和 stapling。

`archiveSha256` 与 `upstreamExecutableSha256` 证明输入匹配锁定版本；运行时摘要证明最终字节匹配本包清单。重新签名后的文件不能宣称与上游逐字节相同，NOTICE 应说明未修改功能代码但应用了发行签名。可改写清单的攻击者也能改写摘要，因此摘要文件不能单独替代包签名/可信发行来源。

## 5. 业务接入、页面与兼容

实例仍独立启用，由消费者持有租约；消费者包括环境、测试、下载、应用代理/更新任务。释放最后一份租约不关闭实例，手动停止/重启仍检查活动消费者，删除仍检查保存引用。

core/宿主异常退出立即 abort 代次并通知页面。现有路由解析和请求生命周期继续失败关闭；不得因平台禁用、启动失败或回退版本而自动把 xray/chain 模式改成 direct。

平台环境白名单分别维护：Windows 保留必需的 SystemRoot/WINDIR/TEMP/TMP；POSIX 优先绝对路径，仅允许经验证必要的临时目录、系统证书路径等。不得继承全量应用环境、代理变量、NODE_OPTIONS、动态加载注入变量或模型密钥。宿主自身和 core 都执行同一原则。

| 页面情形 | 呈现及操作 |
| --- | --- |
| 支持且未自检 | 展示平台；允许自检，首次启用执行必要检查并显示处理中 |
| 平台未支持/发行关闭 | 保留节点和实例可见，禁用启用、重启、节点运行测试；提供明确原因及普通代理入口 |
| 缺系统加密服务 | 展示系统加密不可用和本平台处理建议；保持已有节点数据，不回退明文 |
| 内核缺失/损坏/权限失败 | 展示分类原因，保留重试自检入口；不引导用户修改摘要或关闭校验 |
| 正在运行 | 保留消费者、待应用修订、停止限制；平台文案不干扰已有共享状态 |

倾向保留可解释的禁用按钮，避免把已有节点整块隐藏。节点编辑、导入和保存仍遵守现有加密条件；不支持本机执行不等于必须删除节点。

错误码建议区分 `XRAY_PLATFORM_UNSUPPORTED`、`XRAY_ASSET_MISSING`、`XRAY_INTEGRITY_FAILED`、`XRAY_ARCH_MISMATCH`、`XRAY_EXEC_PERMISSION_DENIED`、`XRAY_HOST_UNAVAILABLE`、`XRAY_CLEANUP_FAILED`；凭据问题保留 `PROXY_SECRET_UNAVAILABLE`。详细诊断只输出安全枚举和平台，不输出节点 UUID、配置全文或原始子进程错误。若新增码，同步共享错误允许集、IPC envelope、三语资源和 UI 测试。

平台文本通过能力结果单独显示，避免假设现有错误 envelope 已支持任意插值。成功预检文案改为“Xray {version}，{platform}：完整性、系统加密和回环检查通过”，不得提前表达“公网代理可用”。

## 6. 修改范围与现有入口

| 工作包 | 现有文件/目录 | 计划改动 |
| --- | --- | --- |
| 平台与运行时 | `apps/desktop/src/main/xray/` | 增平台表、校验器、适配器；将固定文件名、env、test、stop 从服务中提取 |
| 原生宿主 | `apps/desktop/resources/xray/XrayHost.cs`；拟新增 `resources/xray/host-posix/` | Windows 保持现有机制；新增受版本控制的 POSIX 源码和目标构建脚本 |
| 清单与准备 | `resources/xray/manifest.json`、`.gitignore`、`NOTICE.txt`；`scripts/prepare-xray.mjs` | schema、固定资产、隔离 staging、产物白名单；不忽略宿主源码 |
| IPC 与能力 | `src/main/index.ts`、`src/preload/index.ts`、`src/renderer/src/types.ts`、`packages/types/src/` | 新增能力类型/查询；统一预检类型；打包/开发目录解析 |
| UI 与文案 | `XrayPanel.tsx`、`VlessEditor.tsx`、`XraySelector.tsx`、三语 proxy/errors | 禁用原因、节点测试限制、平台和预检消息、错误码 |
| 打包 | `apps/desktop/package.json`、`electron-builder.yml`、`scripts/package-windows.mjs` | 所有入口接 prepare；POSIX 本机打包、Linux ARM64、签名阶段与链接恢复 |
| 现有隔离发行流程 | `scripts/automation-implementation/package-stage.mjs` 及验收脚本 | 审计其资源路径和运行时清单读取；避免同项目两种打包行为分叉 |
| 验证 | `test-xray-host.mjs`、`test-xray-protocols.mjs`、网络 Electron 夹具、相关 Vitest | 平台参数化、故障注入、包内验收和共享回归 |
| 发布 | `.github/workflows/release.yml` | 构建与验证先于发布；全目标矩阵；新增 ARM64 资源；独立记录失败平台 |

保留业务层的 `ProfileNetworkService`、`AppNetwork` 路由设计；如适配器接入引起小范围调整，必须增加对应失败关闭回归，不能顺手重写网络层。

## 7. 阶段、依赖与退出条件

以下为M0验收后修订的工程人日估算，包含验证和文档，未包含设备排队/证书等待。按用户实施指令，M0 已分配进程监管、资产/签名、平台/凭据三个子任务并行验证，由根任务汇总交叉审查和 CI 证据；表中阶段依赖仍须满足。

| 阶段 | 依赖 | 交付物 | 验收与退出条件 | 估算 |
| --- | --- | --- | --- | --- |
| M0 技术与范围冻结 | 本设计 | 平台/系统矩阵、工具链锁定、官方资产取证、Linux 与 macOS 监管探针、签名顺序实验报告 | 两平台应用/宿主强杀及启动窗口有结果；签名后摘要闭合；密钥服务/原生 runner 可用。失败则修改设计并重估，不进入发布实现 | 2–3 |
| M1 资产和验证基础 | M0 | schema v2、目标解析、隔离 prepare、格式校验、运行时清单及 Windows 旧格式兼容 | 五平台 core 可准备/静态验收；错误目标/哈希/文件边界被拒绝；Windows 原宿主在隔离 v2 目录可启动。业务资源定位与打包入口在 M3/M4 统一接入后才形成应用候选 | 2–3 |
| M2 原生宿主完成 | M0、M1 | Linux 父死亡监管、macOS guardian、独占 TCP/私有 HTTP UDS relay、版本化协议及进程适配器 | 新拓扑故障矩阵、每连接 peer 拒绝、背压/双向 FIN、core 死亡关闭入口、FD 回收通过；外来进程不受影响 | 5–8 |
| M3 服务与 UI 集成 | M1、M2 | 显式 endpoint 协议、能力查询、预检、三语页面、恢复、错误分类、租约回归 | HTTP Xray 前置与既有双跳/应用桥正确接入；共享/引用/revision 语义不变；Windows 回归通过 | 3–4 |
| M4 macOS arm64 产品候选 | M3 | 有效签名的 DMG/ZIP、双内核/程序代理报告、包内故障与安装测试 | R01–R10 在该平台适用项全部通过；Windows 仍通过；不能只交命令行 core 演示 | 3–5 |
| M5 其余新增平台 | M3，复用 M4 方法 | macOS x64、Linux x64、Linux arm64 产物及各自证据 | 各原生架构、两浏览器、密钥服务、AppImage/DMG 及最低系统基线通过；没有设备的目标保留未验收 | 2–4 |
| M6 发行收口 | M4、M5 | CI 验证入口、五平台验收总表、发行与回退说明、候选摘要 | 验收结果匹配同一提交/工具链/产物；所有必选目标合格后才有完整跨平台候选 | 2–3 |

修订总计 **19–30 人日**，单人约 4–6 个工作周；新增工作主要是独占入口、relay 与新拓扑验收，以及 HTTP endpoint 的跨消费者回归。macOS arm64 首个完整候选约 **15–23 人日**。Developer ID、公证自动化预计另加 2–4 人日，证书/账户等待单列。Windows 原生 ARM64 不计入上述估算。

首个平台可以单独形成候选，但不能将其状态更新为“全部跨平台已完成”。任何阶段退出条件未满足，都应保留具体未通过项和下一步，不以跳过测试凑成通过。

2026-12-03 最低 macOS 验证安排：用户明确选择“保留 macOS 13 目标，暂列待验，后续补真实机器验证”。当日 [GitHub runner 镜像表](https://github.com/actions/runner-images) 提供 macOS 15/26，未提供 13。继续完成这些现有原生 CI 目标，报告准确 OS；不得把 15 自动改成最低支持版本，也不得用较新系统的通过结果关闭 macOS 13 待验项。该待验项按用户安排延后，不阻止其余开发，但完整最低系统兼容性仍未验收。

## 8. 验收矩阵

| 编号 | 场景 | 必须观察的结果 | 需求 |
| --- | --- | --- | --- |
| T01 | 新安装，源码目录和系统 Node 不可用 | 包内 core/host 能启动；平台、版本和最终摘要正确 | R01、R09 |
| T02 | zip/core/host/manifest 被破坏或错架构、截断 | 启动前拒绝，错误类别准确，不能通过回退旧清单绕过 | R01、R07、R09 |
| T03 | 无执行位、noexec、路径含空格/中文、只读包资源 | 合法路径运行；不合法权限明确失败；不向安装资源写临时配置 | R01、R06、R07 |
| T04 | 外来普通/REUSEPORT listener 先占，或本入口就绪后外来默认 core 尝试共绑；伪造 UDS peer | 两种抢占顺序均拒绝；错误 peer 收不到业务字节；不报告错误 ready、不终止外来进程；精确清理后才重试 | R03、R04 |
| T05 | 准备中/传配置中/就绪后关闭应用、SIGKILL 主进程 | 本任务拥有进程及监听在预算内消失；无无界等待 | R04 |
| T06 | SIGTERM/SIGKILL 宿主，单独强杀 guardian | 故障可观测、core 被回收、代次失效；用户外部 Xray 仍运行 | R04、R05 |
| T07 | 三实例 × 每个两个不同内核环境 | 六环境经对应线路访问；关一个不影响其余；零消费者保留实例 | R02、R03、R10 |
| T08 | TCP/TLS、WS/TLS、TCP/REALITY 及已支持 flow 组合 | 受控服务端真实传输成功；不支持组合继续拒绝；HTTPS 验证不放宽 | R10 |
| T09 | Xray 作为直用实例、应用代理、链式前置 | Chromium/Camoufox 的 HTTP/HTTPS/WS/WSS 路由正确；停止入口后无旁路流量 | R05、R10 |
| T10 | 更新/下载中重定向、Range、取消、失败响应和实例崩溃 | 请求绑定正确代次；消费者及时释放；断路失败关闭 | R02、R05、R10 |
| T11 | Keychain/libsecret/KWallet 不可用或 Linux basic_text | 明确拒绝凭据操作；不落明文；修复系统条件后可重新预检 | R06、R07 |
| T12 | enabled 恢复、活动消费者停止/重启、节点 revision 冲突 | 保留既有业务语义；草稿与引用不丢；故障不改成直连 | R02、R03、R08 |
| T13 | macOS 重新签名后安装；Linux AppImage 实际挂载启动 | 最终摘要/签名与执行路径一致；应用更新后重新检查；不存在旧架构残留 | R01、R09 |
| T14 | 升级与版本回退、平台功能关闭 | 节点和选择保留；不自动重写线路；失败平台不影响其他正常代理入口 | R07、R08 |
| T15 | argv/env/日志/临时目录检查 | 无 UUID、凭据或完整配置；Windows core 仅 IPv4 回环 TCP；POSIX host 仅 IPv4 回环 TCP、core 仅私有 UDS；UDP 和外部监听关闭 | R06 |
| T16 | 最低系统与较新系统、冷启动和重复启停 | 记录准确环境、次数与耗时；无持续进程/句柄/端口增长 | R01、R04、R09 |

建议每个监管故障场景至少重复 20 次，包含 ready 前后时机；阈值在 M0 冻结。退出不仅检查 PID 是否存在，还检查进程身份、是否仍执行、端口是否归属/释放，避免把 PID 复用或短暂僵尸状态误判为存活服务。

测试分别运行在 Windows x64、macOS arm64、macOS x64、Linux x64、Linux arm64 的实际候选上。Windows 按对应进程终止机制验证，不把 POSIX signal 名称机械套用。Core 层无桌面 CI 可以覆盖协议；产品层 Linux 必须有可用桌面会话和密钥服务。

沿用 [现有宿主测试](../apps/desktop/scripts/test-xray-host.mjs)、[协议测试](../apps/desktop/scripts/test-xray-protocols.mjs)、[UI 测试](../apps/desktop/tests/network-xray-ui.test.tsx) 和已有网络夹具扩展。历史 Windows 测试数量只作基线参考，不计入新候选通过数量。公网运营商可达性、TUN 路由隔离和未列出的系统版本不由这些受控测试证明。

## 9. 工具链、CI 与发行

M0已冻结构建Node22.23.5、Yarn4.5.0、Electron33.4.11、better-sqlite3 11.10.0、builder25.1.8；后续统一构建入口采用这些版本。需要修正的旧配置差异：`.nvmdrc` 为 22.23.5，CI 使用 Node 24；公共 builder 固定 Electron 33.2.0，桌面依赖及 0.4.6 发行记录使用 33.4.11。优先沿用新指定的构建 Node 和已有已交付 Electron 候选做兼容验证，再明确锁定；不得同时存在隐式不同的默认值。原生模块按最终 Electron ABI 和目标架构构建，不能按开发机 Node ABI 代验。

所有目标保留纯构建/验证入口，默认 `--publish never`。release workflow 已改为先构建、验证和收集五平台原始被测包，再生成更新元数据；公开发布仍需要完整资格和明确授权。正常打包必须继承原 publish provider 配置，以生成包内真实 app-update.yml；禁止通过 publish:null 或验收后补文件绕过更新配置。构建进程清除发布凭据。当前仅实现和验证了发布流程代码，未创建标签或 Release。

Linux ARM64 需要明确可用的原生 runner 或自托管机器；不把当前 ubuntu-latest 推断为 ARM64。Intel Mac runner 的可用性须开工时重新确认。签名凭据只在相应发行任务使用，证书是否具备不会由规划文档自动假定。

构建重复性包括 workspace 链接恢复：现有 `package-windows.mjs` 已有 finally 恢复逻辑，推广这一约束；不能把“破坏链接后手动 yarn install”作为常规验收步骤。不同架构使用独立工作目录/依赖/staging，避免一个构建覆盖另一个原生模块。

每个候选记录：源提交、完整平台/OS/CPU、构建 Node、Electron/内嵌 Node、builder、宿主编译器、Xray 版本、原始和最终摘要、签名模式、安装包摘要、测试场景/次数/耗时、失败及未覆盖项。证据仅在这些条件一致时复用。

拟议证据目录为 `scripts/xray-cross-platform/evidence/<platform-key>/<candidate>/`，报告使用相对路径或 `<项目根目录>`，去除机器用户名及私有节点信息。CI 产物链接必须指向具体候选，不能只写“latest 通过”。

## 10. 回退与执行约束

平台开关为明确的发行配置，以目标平台为单位；主进程能力查询、启动与恢复共同遵守，不能仅隐藏 UI。关闭后保留节点、实例 enabled 意图与环境引用，展示平台暂不可用，禁止隐式直连。已有运行实例的升级/关闭需要先按租约与应用生命周期完成受控退出。

代码回退以完整应用包为单位，同时回退匹配的 core、宿主和运行时清单；禁止混装新宿主与旧哈希。无数据库迁移降低回退成本，但跨系统迁移凭据仍必须走现有加密导入/导出流程，不能复制系统加密密文声称跨平台通用。

实施前从最新已确认代码创建专用开发分支，复查当前测试分支与未提交文件，使用隔离构建/测试目录；不得复用用户正在运行的实例、模型、浏览器环境或外部 Xray。提交只包含本工作包的文件，合入与发布按后续明确指令执行。

M0–M5已在各自报告限定的原生环境和候选范围内验收。M4包含Windows和两种macOS的安装及真实双浏览器矩阵；M5包含两种Linux的解包及真实挂载AppImage完整矩阵。M6继续要求同一最终候选的五平台证据与原始被测安装包闭合，不能将分阶段不同候选的通过合并为最终发行通过。此前 `0bf5a47` 已完成 Windows 真实 0.4.6→0.4.7→0.4.6→0.4.7 手动 NSIS、16 次认证请求、原 B 恢复和独立原包收据；Linux 两架构也取得独立原包收据。macOS13依用户决定暂列待验；Mac K2/K3、Developer ID/公证、其余平台安装升级、自动更新与完整发行仍须独立验收。当前 `3f4d71b` 的双 Mac 正常 K2a、Windows/Linux 原包收据已通过独立复核，四项同源故障验证正在运行，见[本轮原件审查](../scripts/xray-cross-platform/m6/review-47336918971.md)；各历史候选的失败与修订保留在对应记录中。


### M6 实测后的执行修订

Linux 两架构已完成真实 A-B-A-B，同一私有桌面/密钥会话内各四阶段、十次认证成功和三次明确拒绝，并正常回收。Windows 已完成应用 A-B-A 与禁用策略 B-D-B；这些 0.4.6 同版本字符串的结果不授予安装器版本升级资格。新增 Linux B-D-B 在原完整 M5 与 A-B-A-B 清理后串行执行，D 通过正常 AppImage 构建在会话前准备。必须保留外层 keyring/dbus 正常关闭证据及独立 source/run/attempt/session 绑定。

安装升级候选仅将桌面应用版本提升为 0.4.7，真实旧 A 继续使用不可变 0.4.6 源码。Windows 使用两个固定原始 NSIS，在同一安装路径、SID 和 userData 上执行 A→B→A→B，保留 enabled 意图、引用和原密文，最后恢复原 B 完整字节及保护属性。每个安装步骤只执行一次；未知结果、崩溃或未恢复 B 时不得保留待分发二进制。这项资格仅为 Windows 当前用户手动 NSIS，不推导 Mac/Linux 版本升级或真实自动更新通过。

macOS 原登录钥匙串的 A/B/D 凭据调用仍存在已记录超时；新方案使用专用 CI 账户中预置合成密钥的私有 Keychain，仅允许本次 A/B/D 的确切 ad-hoc 身份。先验证私有资源创建、访问和独立恢复，再启用真实业务往返及故障注入。首轮两架构编译、产品和 A/D 准备通过，准入因误比较两种清单格式的摘要而失败；修复保持两套完整校验独立，等待重新原生验证。这个场景不能覆盖原用户登录钥匙串迁移、首次系统项目创建、真实签名信任或免提示升级。

macOS 13 继续保留为首版目标并暂列待验，后续补真实机器验证，不提高最低系统来消除待验项。托管 ARM runner 偶发未分配属于未执行；其他候选、架构或系统的通过不能替代。M6 实现完成、当前范围原生验证、正式发行资格分别记录。

### 0.4.7 当前原生结果与下一步

候选 `b3e6145` 的 M3 五目标均通过；Linux run `47213254141` 两架构完整 M5、ABAB、BDB 与私有会话关闭均通过。原始 retained 收据、真实 AppImage 和 packaged updater 配置已按该候选源码独立复核；具体边界和哈希见[Linux 原生审查](../scripts/xray-cross-platform/m6/review-47213254141.md)。这使 Linux BDB 从“已实现待验”转为“当前候选范围通过”，仍不能替代其余平台或自动更新资格。

同候选 Mac 两架构产品、A/D 准备及 10 项准入检查通过，但 fixture 在配置序列化时失败；Windows 在依赖安装前的源码冻结入口提前加载 npm 包而失败。原始错误、修复和源码绑定见[Mac/Windows 审查](../scripts/xray-cross-platform/m6/review-47213254024.md)。新候选 `4b59930` 已越过这两处实现缺陷；两种 Mac 在 SecKeychainCreate 之前的 ACL 模板检查失败；独立复核确认原配置一致、私有文件不存在和所属进程回收，尚未验证已创建或已选定 Keychain 后的恢复。Windows 的 sanitized Git 读取缺失 EOL 配置已在隔离仓库复现，须在不放宽源码一致性检查的前提下修复并重验。

后续顺序仍为：完成 K2a 正常原生访问与恢复 → 在包含故障执行器的同一候选上复验两种 Mac 的 K2a → K2b 所需故障恢复与 K3 业务 → 对最终同源五目标及被测原包汇总。Windows 手动 NSIS 升降级与原 B 恢复可同步推进。K3 采集和只读聚合已实现：绑定原 fixture、独立 recovery、原始 sealed/final 审计、18 份业务审计以及 ABAB/BDB raw，单独复核实际网络请求、签名、账户、密文和清理。工作流保留 gate 模式，只有所需 K2 原生证据完整后才启用 business；失败后恢复成功不能改写原业务失败。

候选 `cb75f04` 的 [run 47230134070 原件审查](../scripts/xray-cross-platform/m6/review-47230134070.md)确认 Windows 应用 A-B-A/B-D-B 通过；真实 NSIS 完成两次安装转换，但只完成 A 应用阶段，随后 B 的 ASAR 元数据读取失败，未取得四阶段及最终 B 恢复资格。问题已在两个不同布局的真实 ASAR 中复现，修复仅清除当前归档路径的缓存，保留解析失败拒绝行为。

该轮两种 Mac 已执行创建、解锁、设置和条目创建 API，随后因私有文件权限审计失败而退出；原始 mode/uid/nlink 未记录，不能推定具体权限值。Python 的 `nativeFixtureExecuted=false` 保持原样，但不能据此声称没有创建副作用。清理和独立恢复仍为 UNKNOWN。新实现先持久化实际文件身份，再对验证过的文件描述符修正权限；API 成功到身份记录持久化之间仍存在明确未覆盖窗口。该修复已通过[两架构 SDK 检查](../scripts/xray-cross-platform/m6/review-sdk-47236955346.md)，完整原生复验候选 `a11960e`、run `47238435196` 已启动，尚无通过结论。

`a11960e` 的[完整原件复审](../scripts/xray-cross-platform/m6/review-47238435196.md)进一步修订执行重点：Windows 原运行门禁完成真实 NSIS 四阶段、16 次认证请求与原 B 恢复，但独立 Python 校验发现跨语言 JSON 中的高位文件身份整数精度丢失，未保留安装包；须使用精确字符串重验，不能按原 JS gate 单独授予发行资格。ARM Mac 的保存代理回执竞态已确定性复现并修复；Intel Mac 已原生修正 0644→0600，但后续固定创建流程出现 inode 变化，恢复仍未知。需为合法系统写入建立明确的身份过渡证据，并继续拒绝无法解释的替换。

同候选 Linux 两架构的五项产品与兼容要求、原 AppImage 及 updater 都通过[独立复核](../scripts/xray-cross-platform/m5/review-47238435239.md)，发行收据因 GitHub 当前 attempt 的 jobs API 返回 HTTP 502 而缺少来源记录。为只读 API 增加有限重试与总时限；新原生候选必须重新取得真实来源，不回填原失败。旧 Linux 依赖安装停滞已限定为产品执行前，后续增加 12 分钟步骤上限及有限 APT 等待。

K2b 四项固定故障的执行器、同源双架构原件准入和独立复算已完成本地实现，并接入显式手动 fault 模式，默认仍为 gate。每个 fault job 必须先对自己新构建的 A/B/D 完成正常 K2a；两架构前置候选、当前源码和本 job 包均重新核对。恢复未知仍拒绝通过，故障原件不能替代 K3 业务。该接线初次形成时尚未运行原生 K2b，执行条件与证据边界见[工作流接线](../scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-workflow.md)。

`0bf5a47` 两种 Linux 和 Windows 的当前范围原生收据已通过；Mac ARM 在创建后确认缺少初始 PARTITION_ID ACL，Intel 则在普通浏览器矩阵的启动就绪检查失败。原失败与未知恢复保留。修复通过公开 API 在创建条目时设定精确 A/B/D 分区，随后要求受控更新前后分区、owner 和 DECRYPT 不变；两架构 SDK 编译已通过，但仍待完整原生运行。K3 新增双架构正常/四项故障原件准入、独立业务 closure 和发行 sidecar，已完成本地集成回归。执行顺序与收据要求见[K3 工作流](../scripts/xray-cross-platform/m6/compatibility/posix/keychain-business-workflow.md)。

后续 `6eea2a0` 已在两种 Mac 实际验证精确初始分区，Windows/Linux 原包收据亦通过；随后发现隐式搜索列表随默认项变化，需要先显式选择搜索列表。`11b9002` 已在两种 Mac 验证新顺序，以及受控失败后原配置恢复、私有文件删除和进程回收；封存审计仍在 settings 文本解析处失败，safeStorage 探针未执行。严格 parser 与公开工具输出格式不一致已修正并增加有界诊断。该轮 Windows 初次 NSIS 崩溃、WER 查询超时，原因未确定，M6 安装循环未执行；Linux 两架构继续通过原件复核。历史结果见[11b 原生复审](../scripts/xray-cross-platform/m6/review-47263112304.md)。候选 `03eccf4` 同时纳入正式发行前置接线：显式五个同源 run ID、单次桌面调用中 Mac business/Windows gate，tag push 仅预检。

`03eccf4` 的双架构 Mac 正常 K2a 已独立复核通过，Windows 和两种 Linux 的当前范围原包收据通过，见[正常原生复审](../scripts/xray-cross-platform/m6/review-47266798856.md)。同 SHA 首次 KF01 的 ARM 实际强杀和独立恢复通过，但 Intel 在本 job 正常前置 A/B/D 探针之后遇到未知进程身份，清理/恢复未获确认，故障未执行；整体运行失败，见[KF01 复审](../scripts/xray-cross-platform/m6/review-47271744140.md)。下一修订先补充原生进程诊断、仅回收自己持有的 Popen，并以不访问 Keychain 的真实 macOS 退出探针验证竞态处理。然后在新完整候选上重新完成双架构 K2a、四项故障和 K3；不把此次未知结果视作进程已退出，也不跨候选拼接五目标最终资格。macOS 13 仍保留为目标，后续补真实机器验证。

候选 `7fa3e1f` 已完成上述进程处理修订。[SDK run 47282181382](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47282181382) 两种 Mac 均在真实退出事件后观察到查询失败，并在回收自有子进程后通过唯一一次原生复查确认 ESRCH；七份声明源码逐项绑定此候选，生产验证器独立复核通过。它验证了受控竞态的处理，不确诊上次 Intel 失败。相同完整 SHA 的产品 run `47282665988`、Linux run `47282666085` 均已成功；双架构正常 K2a、Windows 与两种 Linux 当前范围原包收据也通过独立审查，详见[7fa 原生复审](../scripts/xray-cross-platform/m6/review-47282665988.md)。正常 Mac fixture 各记录零次补查。同源 KF01 run `47286866312` 最终失败：两种 Mac 的正常前置通过，ARM 原故障执行通过，Intel 在故障后的证据读取期间遇到文件变化；后续恢复成功不改写原失败。下一修订用信号前固定的进程身份见证等待退出，避免在 guardian 更新 live journal 时将其当静止原件读取。不可变校验和原资格判断保持严格；具体文件因原诊断缺少路径而未确诊，详见[KF01 复审](../scripts/xray-cross-platform/m6/review-47286866312.md)。

故障调度进一步收敛：先完成本候选双架构 KF01 及其原件复核，再并行运行相互独立的 KF02、KF03、KF04。现有工作流按不同固定分支隔离并发，每项使用全新 runner、账户和资源，并各自重新认证正常 K2a 及验证本 job 包；没有跨用例状态依赖。这样可以减少重复构建的总等待时间。K3 仍按 KF01–KF04 的固定用例顺序接收四个成功 run ID，要求全部相同完整 SHA、两架构和原始步骤完整通过，不能按完成时间排列或混合 attempt。任一项未知或失败仍阻断 K3。

新候选 `18a40a7` 已纳入固定停止见证修复，实施提交 `1c138eb0` 仅含五份源码、测试和说明文件。等待阶段校验并使用不可变 checkpoint 身份，确认 owner/guardian 停止后才严格读取最终 journal；缺见证、已确认故障后的降级、原配置缺失、最终身份漂移和超时继续拒绝。108 项本地 Node 检查、独立 33 项检查及真实归档元数据的十项回放通过。C helper、lease、通用严格文件读取器、collector 与资格判断保持原实现。产品 run `47296148974` 最终 Success45m8s，Linux run `47296149065` Success10m52s；双 Mac 正常 K2a 和 Windows/两种 Linux 当前范围原包收据已独立复核通过，详见[18a 原生复审](../scripts/xray-cross-platform/m6/review-47296148974.md)。同源 KF01 run `47303575557` 已 Success33m1s，双架构原始执行首次均通过，固定停止见证、完整恢复和原件经独立复核。后续 KF02 `47309426675`、KF03 `47309426811`、KF04 `47309428410` 已同 SHA 并行执行；四项齐全后再进入 K3 与最终候选汇总，旧失败及后续恢复结论保留。

KF02 `47309426675` 最终 Failure23m43s。ARM 原件证明：真实 A 已完成一次 safeStorage 往返，但 Node worker 与已登记的 Electron A 使用不同进程组，checkpoint 的同组假设在发出任何故障信号前拒绝了实际树。独立恢复成功只能证明此次 setup 失败后的清理，不构成故障注入通过。还须同步修订 JavaScript 的同组断言，并在 KF02 固定检查点内对稳定、闭合、精确登记的实际父子树证明每个独立组的 leader，再持久化到 ownedGroups；最终恢复证据不得丢弃 checkpoint 的 actor 或组。详见[KF02 原始失败复审](../scripts/xray-cross-platform/m6/review-47309426675.md)。修复后的新源码必须重新取得正常 K2a 和 KF01–KF04 同源原件，不能沿用旧 SHA 的局部通过结果进入 K3。

独立进程组修复已以实施提交 `e095ffeb9253aef50d417d770bfead025772357d` 完成，精确发布 11 份源码和测试为候选 `a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491`。16 项 Python、48 项 Node 检查通过，独立代码复核无阻断问题。正常产品/Keychain run `47315651996`、Linux run `47315651854` 和 Windows 基线 run `47315651893` 已启动；原生新故障与 K3 尚待验证，详见[新候选复审](../scripts/xray-cross-platform/m6/review-47315651996.md)。此前 KF02 两目标失败、独立恢复的有限范围及其它已通过用例分别保留。

后续调度按本轮缺陷位置修订：新候选必须先完成双架构正常 K2a 原件准入；随后 KF01–KF04 四项可在不同固定分支、全新 runner/账户上并行验证。此前先验 KF01 是针对停止见证修复的分批诊断安排，不是用例间依赖；本轮已验证各分支隔离和每项独立前置，可一次覆盖共享校验器改动的四种原生行为。K3 仍严格等待四项两架构首次执行及独立原件复核全部成功，按固定用例顺序收取 run ID。任何一项失败或未知均阻断业务准入。

候选 `a17515d` 正常产品 run `47315651996` 已 Success32m54s，双 Mac 正常 K2a 和 Windows/两种 Linux 当前原包收据独立复核通过。Intel 正常路径实际观察到一次精确 owned-child 回收后的 ESRCH 身份重查并核验完整链。KF01 `47321139699`、KF02 `47321140547`、KF03 `47321140860`、KF04 `47321143342` 已同源创建，等待原生故障结果。旧候选 KF04 两架构原故障通过，但后续 Intel 制品上传 `ENOTFOUND` 导致 run/job 失败，仍不具备 K3 准入资格；见[KF04 原件复审](../scripts/xray-cross-platform/m6/review-47309428410.md)。

候选 `a17515d` 的新故障批次出现另一个独立问题：KF02、KF03 Intel 本 job 的正常 Keychain 前置查询已登记 Renderer 时得到 BSD0/ESRCH 但 kill(0) 成功，严格规则保持 UNKNOWN，未执行故障。现有直接 Popen 回收规则不适用于该后代，后续恢复成功也不能补为原注入通过。具体原生诊断见[KF03 前置失败](../scripts/xray-cross-platform/m6/review-47321140860.md)。按实测评估一个仅适用已持久化登记后代、父进程前后精确复查、原期限内单次目标重查的路径；未知/权限/身份变化继续失败，不改变 C helper 的缺失判定，也不操作任意 PID 的 waitpid 或信号。其余当前用例继续完成，修订批次在原始结果收齐后再冻结新源码。

`a17515d` 故障批次已结束：KF04 双架构原故障与整轮通过；KF01/KF03 的 ARM 原故障通过，Intel 正常前置失败；KF02 Intel 正常前置失败，ARM 已确认注入但清理失败。三个 Intel 的已登记后代查询边界已以 `ee2bafe34a0bfd09a1ca1405d182e648e1c4c569` 实现受限重查，Python84/Node12 检查通过，尚未发布或原生验证。KF02 ARM 清理错误缺少 PID/errno/阶段诊断，不能断言同因，先补固定有界诊断和不涉及 Keychain 的真实自有进程清理探针，再冻结下一候选；见[KF02 本轮复审](../scripts/xray-cross-platform/m6/review-47321140547.md)。

后代重查、清理诊断与真实进程探针已精确发布为候选 `3f4d71b728b68dadab50d732324c81793adfb83e4a96d9336ea1d48ce658859c`。Python89/Node14 检查及独立代码复核通过；SDK run `47334586924` 双 Mac Success40s，三个真实进程机制原件独立复核通过。该进程级结果不能证明历史 KF02 清理根因，也不授予 Keychain/业务验收。同一 SHA 已启动产品/正常 Keychain `47336918971`、Linux `47336918918` 和 Windows 基线 `47336919051`，详见[候选原生复审](../scripts/xray-cross-platform/m6/review-47336918971.md)。

`3f4d71b` 正常产品 run `47336918971` 最终 Success38m20s。双 Mac 正常 K2a 原件与独立恢复均通过；Windows 手动 NSIS 四阶段、16 次认证及原 B 恢复，以及两种 Linux 的原始收据/AppImage 均通过本轮独立复核。已按同 SHA 创建 KF01 `47343155170`、KF02 `47343155095`、KF03 `47343155171`、KF04 `47343156837`，由独立 runner 并行验证。K3 继续等待四项双架构首次结果与原件全部通过。macOS 13 目标和待实机验证状态不变，正式签名、公证、自动更新及公开发布仍单独记录。
