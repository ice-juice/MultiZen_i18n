# Mac 真实禁用策略 D 与 B→D→B 接入计划

目标是同一 GitHub 托管原生 Mac product job 内，在当前 B 上生成唯一当前平台策略差异的完整 D，并验证同一用户数据经过 B→D→B 后恢复原凭据与网络能力。当前为接入设计；Mac D 包及此三阶段运行均未执行。

范围仅新增本目录。冻结的 Windows `../disabled/`、已发布 Mac A 与四阶段循环、真实 workflow 和 progress 不改。新片段由 root 在 native 验证队列合适时集成与发布。

## 1. 同 job B 来源与完整包准入

新增 `admission.mjs`，复用 `../posix/contract.mjs` 的 native context、`mac-baseline-ci.mjs` 的 `sameIdentity`、`validateM4`。只接受当前 `darwin-arm64` 或 `darwin-x64` 的原生 Node 22.23.5，不接受另一架构、仿真、其他 run/attempt/commit。

B 选取 `matrix-executables.json.product` 已用于真实 M4 product 矩阵的 DMG 目录安装副本。读回完整 M4 14 项 gate、22/9 矩阵、目录安装收据和 candidate，核对当前 sourceCommit、全部关键 hash、只读安装状态和完整 bundle 清单；ZIP shared 副本须与同一 candidate 字节一致。此处不重新挂载、安装或代替 mounted 镜像验收。

## 2. D 来源派生，不改 Windows TARGET

新增 `source-variant.mjs`，仅导入冻结 Windows 模块已导出的平台无关 `git`、`cleanEnvironment`、`snapshotPrimary`、`assertPrimaryUnchanged`、`assertIndependentObjects` 及 policy 路径/空声明常量。新 Mac 适配层自行拥有平台校验、唯一策略替换、私有提交和回验；不参数化或编辑冻结模块。

在原生 `RUNNER_TEMP` 的归属目录初始化独立同对象格式仓库，只从本地当前 B fetch 精确提交。无 remote、alternates、符号链接或硬链接共享；B HEAD、全部 refs、已跟踪物理字节/模式、全部物理 `.node` 前后不变。私有 B 的源文件逐项与原 B 一致。

唯一差异为 `XrayReleasePolicy.ts` 的空数组改为当前 target 的单项数组。D 的唯一父提交是 B，仅此文件发生普通内容修改且模式不变。记录 B/D commit/tree、策略前后 hash、diff hash 与源码清单。D 的运行时 manifest 写 D 的真实 Git HEAD。

## 3. 原生完整 D 与正常 ad-hoc 签名

新增 `prepare-macos.mjs`、`package-contract.mjs`。仅在私有 D 按 B 锁文件安装依赖，准备 Electron 33.4.11，调用未修改的统一入口：

```text
entry.mjs package --target <当前原生darwin目标> --dir --publish never
```

沿用当前 `packaging-hooks.mjs` 的 inner 签名、manifest finalization、outer ad-hoc 签名和严格验证。检查 entry/package/native rebuild/native workspace guard 收据，复用 M4 `inspectProduct` 与 POSIX bundle inventory/Mach-O 检查。旧 `inspectMacPackage` 绑定 A 的无原生 Xray 资源契约，因此不用它检查 D。

要求完整 schema2 core/host、同 upstream core pin、同 host 源 blob、同 appId/name/version、原生架构、包内实际主程序与私有构建一致、Info.plist 和签名后完整 bundle 清单。内外 `codesign --verify --strict`（outer 带 deep）及 `Signature=adhoc` 均须通过。

Mac 签名会改变 Mach-O（包括 SQLite addon）字节，因此不能沿用 Windows 的“rebuild 时 SQLite hash 等于签名后包 hash”断言；分别记录原生 rebuild 与最终签名后资源，按现有签名实现证明完整资源与 bundle 封印。不能用重复编译 host 二进制相等取代源码 pin，也不宣称 Developer ID、notarization 或最低 macOS 13 实机已验收。

## 4. 新三阶段 runner 与 Mac 归属观察

新增 `run-macos.mjs` 和小型 `process-observation.mjs`。复用冻结 Windows 模块的平台无关公开 IPC、marker 解析、状态/引用和实测 250 ms 拒绝观察助手；复用现有 `process-observer.c`、M4 capture/wait/terminate、网络 peers 和只读 ciphertext helper。四阶段 runner 的生命周期函数是闭包，不直接调用其整轮入口，不复制或改写原四阶段循环；只新增三阶段所需的归属观察适配。

主程序、host、core、guardian 和全部应用子进程按 PID/启动时间/父子路径独立观察。D 请求前后不得存在归属 runtime；B 正常运行时要求完整 host/core/guardian 链。各阶段正常退出后确认所有已记录 actor 停止及已知端口可绑定；独立 peer 和 TCP 回显在阶段间存活，最终再独立确认回收。unknown、强制退出或未确认退出不能 PASS。

同一新建 B userData 贯穿三阶段；uid/euid、HOME hash、app 名称/appId、native arch、safeStorage 可用性保持一致。保留现有加密和账号环境，不操作 Keychain/ACL，不换 HOME，不增加 crypto/password-store 覆写，不改 secret 或重加密。

无 crypto 副作用的身份/账号/选项读回与 `safeStorage.isEncryptionAvailable()` 分成两个 phase，后者仅调用一次且有 10 秒上限。原生反馈已显示旧 A 在公共 bridge ready 后的加密探针可能阻塞；此事实不构成 D 的兼容结论。新探针超时记为 UNKNOWN/FAIL，停止依赖请求、只按保存的归属身份清理，不重试、不改 Keychain 后端或 ACL。

## 5. 运行验收契约

两个 B 分别完成 Xray、chain、app、ordinary 四条真实认证请求。D 的前三条必须精确拒绝 `XRAY_PLATFORM_DISABLED`，拒绝后实际观察至少 250 ms，并要求源站、VLESS 前置代理、认证出口三个计数器均零增量；D ordinary 仍须成功。固定 12 次路由探针，即 9 次真实成功和 3 次明确拒绝。

D capabilities/preflight/enable/restore 采用同一策略约束；原 enabled=true 保留但无 PID/端口/generation，原因码精确。节点、修订、公开引用、已选路由和原未启用意图保留。返回精确 B 后使用既存原凭据完成请求，且 B generation 更新。

各阶段所有 actor 退出后，复用版本化 `../posix/ciphertext-snapshot.py` 读取两条已知凭据的 hash/长度。此摘要只证明本次无 secret 编辑场景的字节保持，主验收始终是公开状态和真实认证流量。拒绝非空 WAL/journal，不 checkpoint/修复，不输出密文。

## 6. 来源绑定、独立 gate 与交付顺序

新增 CI wrapper、collector、契约测试和独立 workflow 片段，按原生 target 分 evidence 目录。原 Mac frozen environment 逐字节保留；本目录及新增依赖另以当前 B Git blob/物理 SHA 绑定，不能冒充原 freeze 已包含未列出的文件。

准备成功仅为 `PASS_DECLARED_DISABLED_PACKAGE_PREPARATION`，runtime/compatibility 为 NOT_EXECUTED。独立 outer gate 仅在包、源码、账号/crypto、9/3 请求、完整目录和进程回收全部通过时报告 Mac B/D/B PASS。失败 artifact 仍须携带原环境与新增来源证明，仅上传有界 JSON/log/diff。

交付顺序：先纯来源/target/签名收据/marker/流量/collector 小型测试；再冻结精确文件 hash、独立 CI 片段与 source-binding 契约；由 root 接入既有 Mac product 链尾后，分别实测 arm64/x64。禁止本机完整产品构建或伪装 native 验收；macOS 13 目标边界不被当前 runner 版本替代。
