# Linux B-D-B 接入及报告合同

此工作包是待原生联合验收的实现。已有 A-B-A-B 的 47186164314 通过证据不等于新 B-D-B 通过。下面的文件名和状态是接口说明，不是伪造原生报告。

## 准备时点与命令

同一 `linux-product` job 中，在 `run-linux-ci.py prepare` 已锁定 private Electron、SQLite 和 helper 之后、进入 desktop session 之前执行：

```text
node scripts/xray-cross-platform/m6/compatibility/disabled-linux/ci.mjs prepare
```

它有独立 3000 秒上限。只需当前 B 源码和准备完成的 M5 private inputs；不读取尚不存在的 B 产品包。独立 Git 对象库 D 的 soleParent 是当前验证 commit，唯一 source diff 为本 target 的 `XrayReleasePolicy.ts`。D 通过正常统一 package entry 生成 AppImage，保留默认 publish 配置，始终 `--publish never`，不使用 `--dir`。测试将使用同次正常构建产出的 unpacked 包。

准备证据位于 `m6/compatibility/disabled-linux/evidence/ci/<target>/`。`preparation.json` 的关键字段为：

- `kind: M6_DECLARED_LINUX_DISABLED_PACKAGE_PREPARATION`，`status: PASS_DECLARED_DISABLED_PACKAGE_PREPARATION`。
- `sourceCommit/platformKey/runId/runAttempt`、`disabledCommit`，完整 `source`（soleParent、唯一 policy diff、tracked source inventory、独立对象库及 owner marker）。
- `candidateBPackage: NOT_REQUIRED_BEFORE_M5_SESSION`，`runtimeResult/compatibilityResult: NOT_EXECUTED`，`sessionBound/guiApplicationLaunched/cryptoAvailabilityTested: false`。
- 八个固定 preparation steps，每个都具有 exitCode/cleanupConfirmed/timeout/log hash；`m5PreparedRuntimeSha256` 和 before/after protected private inputs。
- 实际 `packageDirectory/executable/package`，正常 `appImage` 的 path/sha256/bytes/architecture 与 `mounted:false`；helper-only metadata delta、Electron 33.4.11 / ABI130 / native SQLite load。
- 原 `updater` 文件检查及摘要。未创建或重写 `app-update.yml`；其 `automaticUpdateExecuted:false`。

`preparation-wrapper.json` 独立保留最外层超时、退出与有界 stdout/stderr。`ci.mjs collect --source <准备证据目录> --destination <新收集目录>` 只复制固定有界文本证据，拒绝 AppImage、二进制或未知文件。

## 同会话 hook

root 在完整 M5 unpacked + AppImage、原 A-B-A-B 都返回 0 且完全清理之后，串行调用本目录 `ci.py.run_in_session(runner)`。只有 `XRAY_M6_LINUX_DISABLED=1` 才运行，默认 0。session 环境白名单及预算接入由 root 完成；本工作包不修改 workflow、release 或 desktop-session。

运行增量 1000 秒（含三次 180 秒业务、三次 60 秒 cleanup、120 秒 admission、90 秒 root startup、70 秒 root close）。job 增量向上取整 17 分钟；会话前 50 分钟准备另计。20 秒首次 readiness、强制 sandbox 启动与原 spawnargs/独立 CommandLine 六开关检查保持不变。

`ci.py.Coordinator` 继承原 `execute/save/actor/cleanup`，非 admit 操作继续调用原实现。共享代码只抽出五个默认内部方法：`harness_command/read_runtime_report/check_runtime_report/validate_ledger/snapshot_inputs`；默认均返回或验证原 A-B-A-B 内容。D 验证自己的真实 `PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP`，不把 raw 改写成 POSIX 通过。

内部角色槽 `candidate` 固定对应 B、`baseline` 固定对应 D，以复用原 actor 所有权检查；对外 stage packageRole 是 B/D/B。新 ledger 为 B1 add/remove、D add/remove、B2 add/remove 六步，固定 `multizen-xray-m6-disabled-<UUID>-b/-d`。原 mounted 六步、A-B-A-B 八步及 ProfileSpec 正则均不改动。

## 运行证据

输出位于 `<M5 OUT>/m6-disabled/`，会被既有 M5 JSON/log artifact 模式保留。

`runtime.json`：

- `result: PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP`；同 source/run/attempt/session/task，真实 disabledCommit 和 `preparationSha256`。
- `inputs.B/inputs.D.package` 完整实际包摘要，三阶段 `B-create/D-disabled/B-restored`，每阶段 `PASS_DISABLED_POLICY_STAGE`、`leaseReleaseStatus:CONFIRMED`。
- `validation` 包含 12 次 public route probes、9 次真实认证成功、3 次明确策略拒绝；D 拒绝至少测量 250ms，origin/peer/exit 计数增量均为零。
- 同 UID/EUID/HOME digest、private session/D-Bus/DISPLAY/XDG、真正 safeStorage backend 和 Secret Service owner；一份新的 userData 贯穿三阶段。
- enabled 意图、引用和 readonly ciphertext 保留；D 额外 enable(off) 明确失败后仍为 enabled=false、status=failed、无 runtime，遵循共享 138f491 合同。
- `updater.B/D` 原文件检查完整相等，动态实际版本 B==D；`sourceGuardsVerified:true`、完整 package inventory before==after、fixture 正常收尾。
- `databaseEditedByHarness/secretEditingCalled/environmentOverrideUsed/browserEnginesLaunched/installerSemverUpgradeTested:false`。

`controller.json`：`kind:M6_LINUX_DISABLED_CONTROLLER`，最终 `status:PASS_M6_LINUX_CONTROLLER`；固定三阶段 actor order、真实 harness exit0、独立 fixture PID/start/namespace/port 回收、无强制清理、inputs/source 不变。ARM 保存新六步真实 policy ledger；native-userns 不启动 root worker。目标端口继续使用已原生验证的 `/proc` 状态和排他 probe listener 证明，不能用裸 bind 或单独 SO_REUSEADDR 代替。

`gate.json`：`kind:M6_SAME_SESSION_LINUX_DISABLED_POLICY_ROUNDTRIP_GATE`；最终 `status:PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP`，含 source/run/attempt/session/disabledCommit、`runtimeSha256/controllerSha256/preparationSha256`、全部 passed checks、`fixtureReclamation.confirmed/policyCleanupConfirmed/inputsAndSourcesUnchanged:true`、空 cleanupErrors。

三份报告均不宣称外层 session 已关闭；`privateSessionClosure:DEFERRED_TO_M5_OUTER_GATE`。root release 仍需同 session 的最终 `private-session.json`、其 `sessionContextSha256`、M5 gate 的 privateSessionSha256，以及正常 keyring 和 outerLauncherExitCode。constructor/admission 提前失败时可能只有 `admission-failure.json`；不能合成完成报告。

## 冻结依赖与源码守卫

普通 controller 冻结原 Linux source set、本目录所有 py/mjs/json、共享 disabled business/source contracts 和只读 updater checker。root worker 明确冻结原 NativeOps、原 ABAB state/contract/policy、新 state/contract/policy；仅为 argv 限额静态压缩已核 SHA 的 NativeOps 源，root 解码后再次核原摘要，再 compile。总 program 必须小于 120 KiB。root 不从 stdin 接收代码，也不 import 可变工作树。

D 准备前后使用原完整 primary snapshot 守卫。M5 会合法新增 B native 包，因此运行 admission 另外建立完整 runtime snapshot：旧 tracked source/refs 必须相等，旧 native entries 必须逐项不变；M5 新增项由同轮 M5/ABAB 包、库存和门禁绑定。在 B-D-B 期间再要求完整 runtime snapshot 相等，不把正常 M5 新包误算成 D 准备对原工作区的修改。

本地 fake-kernel 六步重放只证明状态机与防护逻辑，不代表 Linux 原生 AppArmor mutation。交付清单将分组列出共享抽取、本目录实现、冻结依赖和本地验证。最终可用性仍需 root 执行两架构完整 M5 → A-B-A-B → B-D-B 联合原生验收。
