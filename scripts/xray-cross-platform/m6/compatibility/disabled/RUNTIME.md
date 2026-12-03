# Windows B→D→B 真实应用验收入口

此入口已实现，尚未在托管 Windows 实机执行。小型契约测试与语法检查不能替代真实 D 打包或 B→D→B 验收。

`prepare-windows.mjs` 和 `source-variant.mjs` 仍是独立准备层。`run-windows.mjs` 消费其 PASS 收据和同 job 实际 NSIS 安装后的 B，启动 B、D、同一个 B 三次。原 `run-windows-roundtrip.mjs` 的 A→B→A 循环保持原样。共享已有 public-state、完整包检查、进程观察/回收和网络夹具；新增 Windows 小进程助手仅按已保存 PID、启动时间和父子关系观察归属。

## 通过条件

- 同一份新建、由首个 B 经公开 IPC 写入的 userData，全程不重置、不编辑数据库、不调用 secret 编辑/重加密功能。
- B 两阶段分别完成 Xray、chain、app、ordinary 四条真实认证请求。D 的前三条返回精确 `XRAY_PLATFORM_DISABLED`，每次拒绝后继续至少 250 毫秒排队观测，再读取源站、VLESS 前置代理、认证出口三个计数器，均须零增量；实际观测时长写入 `observationMs`。D 的 ordinary 路由仍真实认证成功。固定 12 次路由探针，9 次真实成功，3 次明确拒绝。超时、资产损坏、普通错误码和仅零流量均不算拒绝。
- D capabilities 显示 disabled 和原因码；preflight、对原未启用实例的 enable 操作显式拒绝。restore 保留原 enabled=true，但公开状态为 failed、原因码精确且无 PID/端口/generation。原未启用实例保持 false/stopped。
- 节点、修订、引用、路由选择和启用意图前后相等。两个 B 的 generation 不同；恢复 B 直接使用原凭据完成认证，不通过重写 secret 修复。
- 每阶段记录主程序身份、runtime 身份/端口、独立 VLESS peer 启动时间及独立 TCP 回显。D 请求前后独立枚举保存的主进程子树，验证没有归属的 host/core。正常退出后确认保存的应用/runtime 身份停止及已知端口可绑定；强制退出、unknown、未确认清理均不能 PASS。
- B/D 完整安装目录前后相等；gate 再独立读回目录。原 B HEAD/refs/源码/物理 `.node` 与准备前相等，私有 D 仍是唯一本策略差异。

公开 preload 的 `invokeUi` 通过 `MULTIZEN_UI_ERROR:` JSON 消息标记传递稳定错误码；`contextBridge` 可能丢掉 Error 自定义属性。`invokePublic` 按既有 marker 契约解析消息并核对尚存的属性。仅 message 的合法跨 bridge 错误可识别；损坏 marker、冲突元数据和其他错误不能当作禁用拒绝。

只读密文摘要复用版本化文件 `../posix/ciphertext-snapshot.py`，固定 SHA256 `10aed9ad857ed2e632bd9a385b74ca1b274923868539d516290dc04af4661025`。必须连同其测试/所属 Mac 提交一起发布。每阶段严格确认所有已记录 actor 退出后才读两条预期凭据记录；SQLite 使用 `mode=ro&immutable=1` 和 query_only，拒绝非空 WAL/journal，不 checkpoint/修复。仅输出长度/hash、文件前后不变证据，不输出密文或解密。这只是本次无 secret 写入场景的辅助证据；主结论仍来自公开意图/引用及真实认证流量。

## CI 集成

`ci-steps.yml` 是待 root 集成的 6 步片段，放在既有 Windows A→B→A artifact 上传之后；片段没有修改真实 workflow、已有 A/B/A 循环、产品 M4 命令或上传顺序。Windows 总预算要求 85 分钟（原 45 + D 准备 25 + B/D/B 运行 15），由 root 在 workflow 单独设置；单阶段上限仍为 25 和 15 分钟。D 再次私有安装锁定依赖并完整构建，耗时尚待实机观测。

```text
node scripts/xray-cross-platform/m6/compatibility/disabled/ci.mjs test
node scripts/xray-cross-platform/m6/compatibility/disabled/ci.mjs prepare
node scripts/xray-cross-platform/m6/compatibility/disabled/ci.mjs run
node scripts/xray-cross-platform/m6/compatibility/disabled/ci.mjs gate
node scripts/xray-cross-platform/m6/compatibility/disabled/ci.mjs collect
```

前 3 步要求同 job M4、A/B/A 已成功；gate/collect 在非取消的失败场景仍留证。`ci.mjs` 复用 dependency 安装前的 M6 冻结源码集合。执行子进程不继承 GitHub/registry token、Git 注入、NODE_OPTIONS 或 runtime 预置覆写。没有自动重试应用动作。

输出位于本目录 `evidence/windows/`；collect 只准入约定 JSON、有界日志及策略 diff，总量最多 16 MiB，不上传可执行文件、userData、SQLite、密文原文或 token。collect 额外逐字节复制原 Windows M6 `environment.json`，校验原件及副本 hash、run/attempt/commit，并把 hash 写入 artifact index；原件不改写，环境文件缺失或身份错配即拒绝收集。即使 D gate 失败，产物也携带安装依赖前的完整冻结来源集合。最终上传目录为 `../.runtime/disabled-upload/`，artifact 名为 `xray-m6-disabled-win32-x64-<attempt>`。

顶层 `gate.json.kind` 为 `M6_SAME_JOB_DISABLED_POLICY_ROUNDTRIP_GATE`，只有 6 项检查全部通过才写 `PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP`。准备层的 `PASS_DECLARED_DISABLED_PACKAGE_PREPARATION` 始终不能代替运行 PASS。导入器需按这个新 outer.kind 识别，区分 `sourceCommit=B` 与 `disabledCommit=D`；失败或未运行保持 FAIL/NOT_EXECUTED。语义版本与 appId 保留，仍不覆盖 installer semver 升降级。
