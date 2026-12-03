# Mac 当前 B → 原生禁用策略 D → 原 B

此目录独立实现 `darwin-arm64` 和 `darwin-x64` 的真实 D 准备、三阶段应用运行及 gate。尚未执行 Mac D 原生构建或 B→D→B；本地小型测试不代表 Mac、Keychain 或兼容性验收通过。接入设计见 `PLAN.md`。

## 入口与包身份

`ci.mjs` 提供 `record`、`test`、`prepare`、`run`、`gate`、`collect`。必须在现有 GitHub 托管原生 Mac product job 内、Node 22.23.5 / Yarn 4.5.0 / Electron 33.4.11 环境执行。B 绑定当前 M4 `matrix-executables.product` 的实际 DMG 目录安装副本，同时回验 DMG/ZIP 两副本与 M4 candidate 的 hash、完整目录、只读状态、14 项 gate 和 22/9 矩阵。

`source-variant.mjs` 仅复用冻结 Windows 模块的平台无关 Git/原始工作区保护函数；没有改动 Windows TARGET。私有 D 用相同对象格式从本地精确 B 获取独立对象，B 是唯一父提交，唯一普通源文件差异是 `XrayReleasePolicy.ts` 将空数组改为当前 Mac target 单项数组。源码、模式、refs、原生模块和 diff 均留证；manifest 的 sourceCommit 必须为 D。

`prepare-macos.mjs` 在独立 D 中安装原锁依赖，通过原统一 entry 完整构建及正常 ad-hoc 签名，不替换 IPC、不损坏资源、不改变版本/appId、core pin 或 host 源码。复用当前 M4 包检查与现有签名实现，核验正常 schema2 资源、Mach-O 架构、inner/outer 严格签名、完整 inventory 和真正打包 Electron 的 SQLite ABI 130。ABI 检验仅运行 Node 模式的原生组件，不启动 GUI 或验证 Keychain。

Mac 签名会改变 Mach-O/SQLite 字节，分别记录 rebuild 收据与最终签名后包；不把未签名 addon hash 强行要求为签名后 hash。准备成功只写 `PASS_DECLARED_DISABLED_PACKAGE_PREPARATION`，runtime/compatibility 为 NOT_EXECUTED，cryptoAvailabilityTested 为 false。

## 真实运行要求

`run-macos.mjs` 使用同一份新建 B userData，固定执行 B-create、D-disabled、B-restored。所有节点、凭据、指纹环境和已选路由由公开 IPC 创建；不编辑数据库、不重置数据、不做 secret 编辑/重加密。

两个 B 各完成 Xray、chain、app、ordinary 四条真实认证请求。D 的前三条必须精确返回 `XRAY_PLATFORM_DISABLED`，并在拒绝后实测至少 250 ms，再验证受控源站、VLESS 前置代理、认证出口三个计数器均零增量；D ordinary 仍成功。固定 12 次路由探针，即 9 次真实成功、3 次明确拒绝。`observationMs` 记录实测时长，普通异常或超时不会成为拒绝证据。

同一 uid/euid、HOME hash、应用名称/appId、原生架构与启动选项贯穿三阶段；禁止 password-store、mock-keychain、Node 模式及 runtime 资源覆写。先单独读取无 crypto 副作用的身份/选项，再执行一次、最多 10 秒的 `safeStorage.isEncryptionAvailable()`。原生旧 A 已出现 bridge ready 后 crypto 探针阻塞，不能据此推断 D 成功或失败；新探针超时记录 UNKNOWN/FAIL，停止后续依赖请求，不重试或修改 Keychain/ACL/backend。

D 保留 enabled=true 的原意图，但状态为 failed、原因码精确、无 PID/端口/generation；原未启用实例仍为 false/stopped。节点、修订、引用和选择保持。返回原 B 后以既存凭据重新认证，B generation 更新。

基于现有 C 观察器、B host 身份探针和 M4 归属清理函数，记录整个应用子树及 host/core/guardian 链；D 请求前后不得存在归属 runtime。每阶段正常退出后确认所有已记录应用/runtime actor 停止，已知端口可绑定。独立 VLESS peer 和 TCP 回显在各阶段间存活，最后独立确认 peer PID/start 和端口释放。unknown、强制退出或清理未确认不能 PASS。

复用版本化 `../posix/ciphertext-snapshot.py`，在全部 actor 确认退出后读取两条预期凭据的密文长度/hash，拒绝非空 WAL/journal，不 checkpoint/解密/修复。它只辅助证明此无 secret 编辑场景；真实认证和公开意图/引用仍是主要结论。

## 独立来源证明与交付

`record` 逐字节保留原 Mac preparation `environment.json` 为 `original-mac-environment.json`，并按当前 B 的 Git 对象证明本目录及新增依赖源码。新 `environment.json` 明确区分原冻结来源和新增 Git 绑定，不声称原 freeze 已覆盖未列出的文件。

目标独立目录为 `evidence/<platformKey>/`，上传暂存为 `.runtime/upload/<platformKey>/`。失败产物仍包含原环境、新环境、Git source objects、相应 M4 收据、准备/运行报告和有界日志。collect 只允许固定文件集合，最多 48 MiB，不上传包、userData、SQLite、密文原文或凭据。

顶层 `gate.json.kind` 为 `M6_SAME_JOB_MAC_DISABLED_POLICY_ROUNDTRIP_GATE`，6 项检查全过才写 `PASS_MAC_DECLARED_DISABLED_POLICY_ROUNDTRIP`。顶层 sourceCommit 是 B，disabledCommit 是 D；准备 PASS、启动成功或 crypto UNKNOWN 不能替代三阶段运行 PASS。Importer 须按此新 kind 单独识别。

`ci-steps.yml` 为待 root 集成的 7 步片段，不修改真实 workflow 或已有循环。新链依赖 M4 成功和自己的前驱步骤，可独立留证已失败的旧 A 四阶段场景；它要求原 Mac冻结环境仍在。准备和运行上限分别保持 25/15 分钟，总 job 预算由 root 审核，未证明现有预算一定足够。无 token 环境、发布步骤或 Keychain 操作。

此任务不覆盖 Developer ID、notarization、installer semver 升降级或浏览器引擎升级。macOS 13 仍是独立待实机验证的目标；当前 runner 版本不能替代它。

小型源码与契约检查：

```text
node --test scripts/xray-cross-platform/m6/compatibility/disabled-macos/source-variant.test.mjs scripts/xray-cross-platform/m6/compatibility/disabled-macos/package-contract.test.mjs scripts/xray-cross-platform/m6/compatibility/disabled-macos/runtime-contract.test.mjs scripts/xray-cross-platform/m6/compatibility/disabled-macos/admission.test.mjs scripts/xray-cross-platform/m6/compatibility/disabled-macos/ci.test.mjs
```
