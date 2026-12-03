# Xray 跨平台需求评估

日期：2026-12-03。评估基线：本地 `47a84bd`，对应远端 `main` 的 `6ff86bc`。状态：需求与设计评估完成；M0–M3 已通过五平台原生门禁，M4 产品验收和 M5 扩展验证进行中，M6 尚未完成。本文保留初始评估依据；当前实施状态见 [阶段记录](../scripts/xray-cross-platform/progress.json)，M0 对初始方案的修订见 [M0 结果记录](../scripts/xray-cross-platform/m0/RESULTS.md)。

输入：[原始方案 A](xray-cross-platform-plan.md)。实施分解见 [开发方案](xray-cross-platform-development-plan.md)。本评估保留原方案作为输入记录；存在差异时，以本评估及开发方案中的明确决策为实施建议。

## 1. 评估结论

建议采用方案 A 的核心方向：固定版本的官方 Xray 二进制随应用交付，保留现有共享实例、租约和网络路由。它能复用现有 VLESS 能力，主要工作在资产准备、进程监管、平台预检及发行验证。

原方案不能直接按“macOS 1–2 天，再加 2 天完成其他平台”执行。单 Node 宿主的强杀回收、签名后哈希、构建目标选择、Linux 密钥服务、原生依赖及发布入口均有未闭合问题。建议先做有退出条件的技术验证，再按平台交付；完整范围的初始估算为 **16–26 人日**，M0 新增独占入口与 relay 后修订为 **19–30 人日**，不含等待设备和签名证书的时间。

推荐调整为 **A′：官方 Xray + Windows 原宿主 + POSIX 原生宿主**。macOS 原生宿主需要独立守护机制；Linux 使用子进程父死亡信号并验证启动竞态。M0 已在四个原生 POSIX 平台证明这些监管机制，生产宿主与独占 HTTP UDS 入口整合仍由 M2 重新验收。

## 2. 需求范围与优先级

| 平台 | 本期定位 | 交付条件 |
| --- | --- | --- |
| Windows x64 | P0 回归平台 | 保留 `XrayHost.exe` 和 Job Object；已有共享、链式及程序代理行为回归通过 |
| macOS arm64 | P0 首个新增平台 | 原生宿主、完整应用、签名后完整性与双浏览器真实路由验收 |
| macOS x64 | P1，本期完整范围 | 原生 Intel 应用与依赖验证；Rosetta 测试不能代替 Intel 验收 |
| Linux x64 | P1，本期完整范围 | AppImage、桌面密钥服务、双浏览器与异常退出验收 |
| Linux arm64 | P1，本期完整范围 | 新增构建目标与原生 ARM64 验收资源，验证原生模块和浏览器资产 |
| Windows 原生 arm64 | 后续独立需求 | 现有 `arm64-compat` 是 x64 模拟兼容包，不算原生 ARM64 支持 |

P1 表示在首个平台之后实施，不表示从本期范围删除。某个平台缺少验收设备时，应明确标为“未验收”，不能标记整项跨平台需求完成。

初始测试基线建议为 macOS 13 与一版较新系统、Ubuntu 22.04/24.04 桌面环境；这不是既成兼容承诺。最低版本最终取 Electron、Xray、原生模块和两种浏览器实际要求的交集，在技术验证阶段冻结。Linux 首期以 glibc 桌面环境为范围，不承诺 Alpine/musl、无桌面服务器、Flatpak 或 Snap。

保留的非目标：TUN、系统全局代理、geoip/geosite、协议更换、内核热更新、Mac App Store、常驻系统服务。Developer ID 与公证为可独立排期的正式发行增强，不将证书申请隐含在功能估算内。

## 3. 可验收的用户需求

| 编号 | 用户结果 | 验收口径 |
| --- | --- | --- |
| R01 | 安装后即可使用本机内置 Xray | 包内存在正确架构的内核和宿主；不要求系统 Node、全局 Xray 或首启下载内核 |
| R02 | 一个实例供多个环境和程序请求共用 | 三个实例服务六个双内核环境；关闭一个环境不影响其他使用者；零消费者不自动停实例 |
| R03 | 启停状态可信 | 所有权、独占回环监听和本机协议检查通过才显示就绪（Windows SOCKS、POSIX HTTP）；有消费者时停止/重启仍被拒绝 |
| R04 | 退出或单个监管进程故障后不遗留代理 | 按明确故障模型验证主进程强杀、宿主强杀、守护进程强杀及启动中退出；只清理本应用拥有的进程 |
| R05 | 代理失败不会悄悄直连 | 实例死亡使代次租约失效；环境、链式路由、下载及更新请求失败关闭，不自动转直连 |
| R06 | 凭据保持受保护 | UUID 仅经私有 stdin 管道传递；不进 argv、环境、普通日志或临时配置文件；系统加密不可用时拒绝保存/使用 |
| R07 | 能分辨不支持、安装损坏和系统条件不足 | 页面给出平台与明确原因；不支持的平台禁用运行操作；缺密钥服务不伪装成文件损坏 |
| R08 | 可升级、回退且不丢节点 | 继续复用现有节点与实例数据结构、revision、enabled 和保存引用；平台关闭不重写用户线路 |
| R09 | 每个平台产物可追溯 | 记录源提交、平台架构、工具链、内核与宿主摘要、签名模式、测试结果和未覆盖项 |
| R10 | 两种浏览器和应用网络真正可用 | 通过受控 VLESS/REALITY 与 TLS 路由访问 HTTP/HTTPS/WS/WSS；SOCKS 问候本身不算端到端通过 |

示例：macOS 用户创建“节点 A”和“共享实例 A”，两个环境选择该实例；关闭环境 1 后环境 2 保持可访问。强杀应用后，本次实例及端口消失；重启应用按原 enabled 配置恢复，旧代次连接不得继续使用。

## 4. 原方案中需要修正的事项

| 编号 | 发现与影响 | 处理决策 |
| --- | --- | --- |
| B01 | `host.mjs` 被 SIGKILL 后没有机会执行退出处理；Xray 已读完配置并不意味着 stdin EOF 会停止服务。Windows Job Object 当前还覆盖宿主死亡 | 单 Node 宿主仅可用于探针；发布采用有故障注入证据的原生监管方案，见开发方案第 3 节 |
| B02 | `kqueue(NOTE_EXIT)` 只通知仍存活的观察者，不能在观察者自身死亡后自动杀子进程；Linux PDEATHSIG 也不能直接等同跨平台进程树回收 | macOS 设计独立守护与互相监测；Linux 验证 fork/exec、父死亡竞态及直接子进程边界 |
| B03 | 签名会改变 Mach-O 字节；先记录可执行摘要再签名会造成运行时拒绝，签完整个应用后修改清单又会破坏应用签名 | 区分上游原始摘要与最终签名产物摘要；签子二进制、生成运行时清单、封装签应用，最后只读验收 |
| B04 | 从在线 `.dgst` 临时取值并自动写回源 manifest，会把版本变更混进普通构建 | 入库时独立获取、核对和固定摘要；普通构建只读锁定清单，不自动修改信任基线 |
| B05 | 按 `process.arch` 选资产混淆构建机与目标架构；公共资源目录也可能混入另一平台的旧文件 | 打包入口显式传 platform/arch，按版本/目标使用隔离 staging；运行时再与进程架构比对 |
| B06 | 当前 CI 的 Windows 发布命令没有调用 `prepare-xray`；Linux 配置只列 x64；mac/Linux 也没有准备步骤 | 所有构建入口接入同一准备契约；增加 Linux ARM64 的配置、任务和验收资源 |
| B07 | 仅把预检错误文案改为动态平台还不够：当前 IPC/UI 错误处理主要传 errorCode，预检成功文案也硬编码 x64 | 增加统一能力查询，平台作为页面信息单独展示；同步三语成功、失败文案和类型 |
| B08 | Linux `safeStorage` 使用 `basic_text` 时现有代码会拒绝；无桌面 runner 的 core 测试不能证明凭据存储可用 | 桌面密钥服务纳入前置条件；不能通过明文回退或关闭安全检查让测试通过 |
| B09 | 源码、构建器与已交付包的 Electron 版本存在差异，Node 新固定值也与 CI 不同 | 在首阶段冻结工具链；区分构建 Node 和 Electron 内嵌 Node，避免原生模块 ABI 错配 |
| B10 | 原方案使用全量 `process.env` 启动 JS 宿主，与“宿主最小环境”目标冲突；还依赖打包 Electron 的 RunAsNode 行为 | 推荐原生宿主消除该依赖；各平台使用显式环境白名单 |
| B11 | 原方案建议忽略 `host.mjs` 或 `XrayHost*`，会把宿主源代码也排除；`*.json` 打包又可能夹带非发行文件 | 仅忽略生成二进制与 staging；源代码受版本控制；包内文件采用明确名单 |
| B12 | 500ms 轮询不能保证“主进程强杀后 500ms 内清理完成”；无界 wait 也可能卡住应用退出 | 用有界关闭与升级终止；设功能回收上限，另记录延迟分布，未测不承诺 500ms |
| B13 | `manifest.runtime.json` 与服务当前读取的 `manifest.json` 名称不一致 | 明确源清单与运行时清单职责；打包路径、开发路径、测试夹具一起迁移 |
| B14 | 原方案附录仅记录 macOS core 启动、配置校验和 SOCKS 问候，未提供完整应用和故障注入证据 | 作为线索保留，不能算 macOS 产品支持验收 |
| B15 | M0 实测官方 POSIX core 的 SO_REUSEPORT 允许与外来复用监听共绑，customSockopt=0 被后续默认设置覆盖 | 由 native host 持有不启用 REUSEPORT 的独占 TCP 入口，core 改走私有 UDS；需要双向端口竞争、每连接peer身份及新拓扑生命周期验证 |
| B16 | M0 CI #5 证明 SOCKS UDS 配置虽合法却无 worker；SOCKS协议未声明 UNIX，通用 UDS listener 的静态支持不足以证明协议可用 | 继续验证官方 HTTP UDS，POSIX 运行时显式返回已有 http endpoint；复用普通 HTTP CONNECT 路径，Windows保持 SOCKS；不修改官方core |

这些事项需要在设计或对应阶段关闭；不意味着重写现有网络服务、代理目录或数据库。

## 5. 故障承诺及边界

必须覆盖正常退出，以及 Electron 主进程、宿主、独立守护进程中的**单个进程**异常终止。故障发生于启动前、配置传递中、就绪后都要测试；前台活着时也必须能发现监管子进程死亡并使租约失效。

不承诺在 macOS 上同时强杀应用和全部独立守护进程后，仍有某个已被杀死的用户态进程执行清理。该平台没有可直接替代 Windows Job Object 的通用 kill-on-close 机制。若业务要求覆盖这种组合故障，需要重新讨论系统服务/平台隔离机制，属于额外范围，不能把“换成 Go/C”当作已经解决。

回收只针对本代次创建并确认身份的进程。禁止 `killall xray`、按名称扫描后结束、仅依据持久化 PID 结束进程；用户的 v2rayN、其他 Xray 及浏览器实例必须保持运行。

## 6. 方案比较与决策

| 方案 | 收益 | 代价与限制 | 结论 |
| --- | --- | --- | --- |
| A1：官方 core + 单 Node 宿主 | JS 开发快，平台代码较少 | RunAsNode/fuse、宿主强杀和进程组清理仍缺保证 | 仅技术探针，不作为完整需求的发行实现 |
| A2：官方 core + 原生 POSIX 宿主 | 可直接使用系统能力、明确监管身份，不依赖用户 Node | 新增小型原生构建与跨平台故障测试；macOS 需守护进程 | 推荐，简称 A′ |
| A3：launchd/systemd 托管 | 可使用系统服务监管 | 安装、卸载、权限和常驻行为改变产品边界 | 本期不采用 |
| 更换代理内核 | 可能获得其他能力 | 需要重新评估协议、许可证、配置和全量兼容性 | 与当前缺口不匹配，不采用 |

宿主语言建议 C11，限定为进程、管道、平台监听查询和生命周期代码；不解析或实现 VLESS，不引入通用插件系统。选用 C 是为了直接控制 POSIX 启动顺序及 macOS 系统 API；如果团队改用 Go，仍须满足相同监管协议、竞态和验收条件，不以语言替代设计证明。

## 7. 证据与待验证内容

本节记录最初评估时的源码和本地依赖静态核对，当时没有运行 Xray 或原生验收。后续 M0 已执行官方 core 与 macOS/Linux CI，详情见顶部链接；尚未完成安装包产品验收，不能把本节历史状态当作当前实施状态。

| 证据 | 本轮确认的事实 |
| --- | --- |
| [VlessRuntimeService.ts](../apps/desktop/src/main/xray/VlessRuntimeService.ts) | 129 行平台门禁；133–143 行 Windows 资产校验；245 行配置检查；276 行宿主启动；364 行停止流程 |
| [XrayHost.cs](../apps/desktop/resources/xray/XrayHost.cs) | Job Object、父进程 watcher、stdin watcher、IPv4 回环监听归属与启动退出码 |
| [manifest.json](../apps/desktop/resources/xray/manifest.json)、[prepare-xray.mjs](../apps/desktop/scripts/prepare-xray.mjs) | 仅 Windows x64；固定 archive/executable 摘要；Framework C# 宿主编译 |
| [electron-builder.yml](../apps/desktop/electron-builder.yml)、[desktop package.json](../apps/desktop/package.json)、[release.yml](../.github/workflows/release.yml) | 全平台资源复制用 exe 过滤；Linux 仅 x64；发布先创建 Release 再构建；CI Node 24 |
| [.nvmdrc](../.nvmdrc)、[0.4.6 构建记录](../scripts/automation-implementation/release-0.4.6/build-verification.json) | 构建 Node 新配置为 22.23.5；0.4.6 记录 Electron 33.4.11；公共 builder 仍固定 33.2.0 |
| 本地安装的 app-builder-lib 25.1.8 `macPackager.js` | 签名路径查找身份，无身份且无自定义签名时跳过/报错；不能只依据 `identity: "-"` 注释宣称已经 ad-hoc 签名 |
| [proxySecrets.ts](../apps/desktop/src/main/proxySecrets.ts)、[VlessCatalog.ts](../packages/profile-manager/src/VlessCatalog.ts) | 系统密钥服务不可用或 Linux basic_text 被拒绝；预检会执行加密读回检查 |
| [XrayPanel.tsx](../apps/desktop/src/renderer/src/components/network/XrayPanel.tsx)、[UI 错误处理](../apps/desktop/src/renderer/src/i18n/errors.ts) | 现有页面无平台能力状态；成功消息只传 version，错误参数不直接参与格式化 |
| [宿主测试](../apps/desktop/scripts/test-xray-host.mjs)、[协议测试](../apps/desktop/scripts/test-xray-protocols.mjs) | 已有可复用场景，但二进制路径固定 Windows；历史执行结果不代表本次候选通过 |

上述最初评估的待验项已由 M0补充：五平台资产锁、格式头约束、两Mac签名顺序、四POSIX监管、密钥服务和ARM64 runner均已有实际证据。仍未验收的是完整安装包、两浏览器和最低系统；原始方案附录仍不能代替这些产品验收。

## 8. 立项与启动建议

需求价值明确，M0技术验证现已完成，进入开发方案M1。按默认范围规划四个新增平台，同时将 Windows x64 设为每阶段的回归约束。M0 完成后才能冻结原生宿主实现和正式交付时间；某项技术证明失败应记录原因并调整方案，不能继续沿用原方案的乐观工期。

最初评估产出为文档设计。随后已创建独立 M0 验证脚本和 CI 分支，未改生产运行时代码或数据库，未发布产品；阶段事实由 [进度记录](../scripts/xray-cross-platform/progress.json) 持续更新。具体交付物、依赖和退出条件见 [开发方案](xray-cross-platform-development-plan.md)。
