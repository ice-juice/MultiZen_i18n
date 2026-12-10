# 指纹一致性 A—D 修复与验收记录

实施范围：当前工作区，Windows x64 的 CloakBrowser 与 Camoufox。由三个子代理分别实施身份/迁移、Camoufox、CloakBrowser，主代理负责旧基线、UI/MCP、并发集成与最终构建。

结论：A—D 的代码修复、迁移和本地自动化验证已完成。E 阶段的可见窗口、完整跨平台与发布安装包验收不在本次通过结论内。代码保留在工作区，未提交或推送。

## A：固定基线

- 冻结修改前的 10 份核心源码及 Git HEAD。
- 原有 20 项品牌/图标/打包修改记录 SHA-256；结束核验无变化。
- 同一旧 Camoufox 配置生成 10 次：10/10 可用屏幕超过屏幕本身；Canvas 种子变化；重新生成未更新底层 seed。
- 基线仅指真实依赖生成的启动配置，未将它写成浏览器页面实测。

证据：`.xiaojiu/fingerprint-consistency/2026-12-09-baseline/baseline-report.json`。

## B：身份持久化与两种引擎

- 新环境保存 seed、身份修订、生成器版本和最终 CloakBrowser seed。
- Camoufox 完整原生配置只生成一次；Canvas、音频和字体种子分域派生，GPU 使用同一厂商的完整受支持能力组合。
- 后续启动复用快照，不重新抽取硬件和噪声；语言、屏幕修改只协调相关属性组。
- 重生身份更换 seed；保留代理、隐私等用户策略。后台校验新建和显式编辑的关联属性，拒绝不一致的 raw patch。
- 快照不包含当前代理 IP、凭据、进程环境或安装路径；引擎资源使用内容标识绑定。
- 快照写入采用 CAS，UI 与 MCP 另传独立预期修订号，防止换 seed 后被旧草稿覆盖。

实际边界：Camoufox 首次创建仍使用 BrowserForge 一次抽样；承诺完整快照保存后的稳定性，不宣称仅凭 seed 可在任意版本重新构建所有属性。

## C：启动一致性

- Windows CloakBrowser 从 PE/安装元数据取得真实版本，并通过运行协议复核；取消失败后沿用固定 147 的路径。
- Windows 使用实测通过的原生语言参数。移除会造成页面/Worker 差异的后置 CDP locale 覆写，保留原生完整会话恢复。
- 新的内核/语言组合先在无账号的隔离本地页面验证；验证失败不打开用户环境。普通系统 Chrome 不能冒充已验证 CloakBrowser。
- 时区默认固定；跟随代理为显式选择。完整代理链探测失败或链路变化明确停止，不静默切回另一时区。
- Camoufox 屏幕和可用区域整组设置，删除随机窗口尺寸；使用 `viewport: null`。
- Camoufox 生产可见模式在空白页检查窗口几何，必要时尝试一次原生 resize；仍矛盾则阻止外部导航。
- Windows Camoufox DPR 2 探针出现 SWGL 启动失败，本版适配器明确拒绝。当前验证的 Windows 设备使用 DPR 1。

非 Windows CloakBrowser 的旧环境保留兼容路径，新稳定模式明确报告未验证。没有把 Windows 结果外推到其他系统。

## D：迁移、归档、恢复与界面

- 旧 CloakBrowser 在归档本地 ID 改变前固定原 seed 材料，不二次哈希最终种子。
- 归档升级到 v5，读取 v1—v4。真实最早期稀疏 v1 采用明确迁移：从旧 UA/platform/GPU 交叉推导 OS，保留原字段并记录补全字段。
- 证据不足或互相矛盾的旧归档在解压浏览器数据前拒绝；损坏的 v5 不套用宽松迁移。
- 旧 Camoufox 未保存的随机身份不能无损恢复，界面明确提示首次固定；稀疏归档补全也有提示。
- 新增身份历史恢复与新身份副本。恢复仅改身份配置；副本使用空浏览器数据目录，只复用共享扩展。
- 恢复期间锁定编辑，使用预期修订号；自动保存串行处理并接纳服务端修订，保留后续草稿。
- 修复跨环境延迟回写、恢复时改名丢稿、保存失败后新草稿关闭丢失三个回归场景。
- 导出要求环境停止，同时保留引擎启动锁和数据锁；扩展安装/清理持有异步修改租约，导出不能与其交叠。
- UI/MCP 接入时区策略，三语言文案与错误码齐全。

## 验证结果

| 项目 | 结果与范围 |
| --- | --- |
| 身份、真实 SQLite、归档和扩展租约 | 15 项通过，包含真实稀疏 v1 和加密 v1—v4 迁移 |
| 原指纹模型与熵脚本 | 3900 项配置断言通过，熵脚本通过 |
| 新身份 UI 与独立回归 | 6 + 3 项通过 |
| 原隐私 UI、语言隔离、引擎管理 | 23 + 9 + 5 项通过 |
| 真实 MCP/隐私模型 | 10 项通过 |
| CloakBrowser 单元测试 | 7 项通过 |
| Camoufox 单元测试 | 4 项通过 |
| CloakBrowser 实际驱动重启 | 10 次完整重启稳定；追加两轮验证音频、原生双标签恢复、CAS 与系统 Chrome 拒绝 |
| CloakBrowser 语言上下文 | en-US、zh-CN、ja-JP、de-DE、th-TH，页面首脚本、同源/跨源 iframe、Dedicated/Shared/Service Worker 通过等价性检查 |
| Camoufox 实际重启 | 10 次完整 headless 重启，主线程/Dedicated Worker、硬件、Canvas、音频稳定；额外两次生产驱动路径通过 |
| Camoufox 默认搜索候选 | 首次 managed 启动和 adopted candidate 再启动均通过，原生资源身份相同 |
| Camoufox 字体/WebRTC 回归 | 11 项本地检查通过：禁用→真实→禁用→恢复默认、远程字体、本机 DataChannel、未验证 masked 拒绝 |
| 类型检查与构建 | desktop、profile-manager、types、MCP 类型检查通过；隔离 main/preload/renderer 构建通过；三语言检查通过 |

运行工具：外层 Node 26.8.1；真实 SQLite/浏览器驱动验收使用 Electron 33.4.11 / Node 20.18.3。没有改动项目的 Node 版本声明。

## 原始证据

- 身份和归档：`.xiaojiu/fingerprint-consistency/identity-ZC1roo/result.json`
- CloakBrowser 10 轮：`.xiaojiu/fingerprint-consistency/chromium-driver-Agf4Hy/report.json`
- CloakBrowser 最新恢复/音频/故障：`.xiaojiu/fingerprint-consistency/chromium-driver-fPbgT0/report.json`
- CloakBrowser 多上下文语言：`.xiaojiu/fingerprint-consistency/chromium-locale-evidence.json`
- Camoufox 10 轮：`.xiaojiu/fingerprint-consistency/camoufox-2026-12-08T23-27-01-834Z/report.json`
- Camoufox 默认搜索/代理补充：`.xiaojiu/fingerprint-consistency/camoufox-2026-12-08T23-33-50-349Z/report.json`
- 字体/WebRTC 回归：`.xiaojiu/font-webrtc-implementation/driver-1796772898587/driver-report.json`
- 最终构建：`.xiaojiu/fingerprint-consistency/build-result.json`
- 源码与保护文件核验：`.xiaojiu/fingerprint-consistency/completion-receipt.json`

早期失败、超时和中断探索结果保留，不计入通过数量。

## 尚未证明的边界

1. Headless Camoufox 的真实窗口可能高于模拟屏幕；它在报告中标为不通过几何检查，不算可见窗口验收。生产拒绝保护已实现，但 headful 调整/缩放仍需 E 阶段实测。
2. Camoufox 的跨源 iframe、SharedWorker、ServiceWorker 全部身份表面尚未完成验证。
3. 尚未验证所有设备/GPU 预设、跨 OS/跨架构迁移，以及任意内核升级后身份保持。
4. 公网 STUN/TURN、外部反 bot 网站评分、安装包安装与发布不在本次验收内。

复验入口见 `scripts/fingerprint-consistency/README.md`。

## 2026-12-11 主线合并验证

A—D 修复已形成独立提交，并按已核验的等价基线从 SHA-1 导入 SHA-256 主线。合并保留主线新增的默认字体规范化、macOS 能力边界和更严格的远程字体渲染检查。

合并候选重新通过 97 项相关 Vitest 测试、15 项身份/SQLite/归档检查、11 项隐私/MCP 模型检查、22 项真实 Windows Camoufox 本地回归、desktop/MCP 类型检查、三语言校验和 main/preload/renderer 构建。原有十轮稳定性报告作为历史证据保留，本轮未把它们冒充合并候选的完整重跑。当前分支只完成本地提交和合并，未推送。

可复核的主线父提交、导入提交及索引源码哈希见 `evidence/fingerprint-consistency-ad/main-integration.json`。
