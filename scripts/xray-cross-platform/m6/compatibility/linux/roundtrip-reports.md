# Linux 同会话 A-B-A-B：报告与外层接入

本文件为字段说明，以下 JSON 是结构示例，不是原生通过证据。真正的三份报告均由同一个 `linux-product` job、同一私有 session 产生，位于 `<M5 OUT>/m6-roundtrip/`。尚未完成 Linux 原生四阶段往返。

## `roundtrip.json`：普通用户执行器的业务原始报告

```json
{
  "schemaVersion": 1,
  "platformKey": "linux-arm64",
  "sourceCommit": "<本轮64位验证提交>",
  "runId": "<本轮run>",
  "runAttempt": "<本轮attempt>",
  "sessionId": "desktop-<本轮32位session id>",
  "taskRunId": "<本轮UUIDv4>",
  "result": "PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP",
  "baselineSourceCommit": "6ff86bcc19811531477c9e3edd3fbfb38cb40ca69e7bfe8b93ae56d6250a06ee",
  "inputs": {
    "baseline": {"sourceCommit": "<真实旧源码>", "package": "<实际A完整package对象>"},
    "candidate": {"sourceCommit": "<本轮验证提交>", "package": "<实际B完整package对象>"}
  },
  "stages": ["<A-create-unsupported>", "<B-enable-and-save>", "<A-unsupported-rollback>", "<B-restore-and-authenticate>"],
  "acceptance": {
    "stageCount": 4,
    "authenticatedRequestCount": 10,
    "unsupportedRouteRefusals": 3,
    "browserEngineUpgradeAccepted": false,
    "uiRendererSandboxAccepted": false
  },
  "fixtureCleanup": {"confirmed": true, "roles": ["<真实PID/start/port和停止观察>"]},
  "cleanupErrors": [],
  "databaseEditedByHarness": false,
  "dataResetBetweenStages": false,
  "dataReusedWithoutReset": true,
  "browserEnginesLaunched": false,
  "installerSemverUpgradeTested": false,
  "privateSessionClosure": "DEFERRED_TO_M5_OUTER_GATE",
  "sourceSha256": {"<仓库相对路径>": "<实际SHA256>"}
}
```

每个 stage 是对象，包含 `name/packageRole/package/result/steps`；通过状态是 `PASS_LINUX_APPLICATION_STAGE`。绑定字段为 `account/session/isolation/runtime/storage/linuxLaunch/mainObservation/lease`。业务字段为 `preflight/unsupportedEnable/savedState/requests/credentialReadbackAbsent/generation/runtimeRoles/unsupportedObservations/ciphertext`。清理字段为 `applicationCleanup/allApplicationActorsStopped/runtimeCleanup/independentAfter/packageUnchanged/leaseCleanup/pageErrors/cleanupErrors`。仅 B 阶段具备 runtime generation，A 阶段必须没有 Xray 运行时并明确拒绝。

实际 B package 带六项 candidate 摘要：`executableSha256/appAsarSha256/runtimeManifestSha256/coreSha256/hostSha256/packagedSqliteSha256`，另有 `mainSha256/version/productName/appId/bundleInventorySha256`。`manifestSha256` 是 `runtimeManifestSha256` 的同值兼容别名。原生 A package 包含其真实旧 manifest 与完整 ELF 摘要，没有伪造 B 的 host/core。

## `controller.json`：独立进程与策略收尾

```json
{
  "schemaVersion": 1,
  "status": "PASS_M6_LINUX_CONTROLLER",
  "platformKey": "linux-arm64",
  "sourceCommit": "<本轮验证提交>",
  "runId": "<本轮run>",
  "runAttempt": "<本轮attempt>",
  "sessionId": "<本轮session>",
  "taskRunId": "<本轮UUIDv4>",
  "admissionSha256": "<实际admission.json摘要>",
  "stages": ["<四次lease和真实actorExitObservations/cleanup>"],
  "harnessExitCode": 0,
  "harnessStopped": true,
  "fixtureActors": ["<登记的独立B-core原生身份>"],
  "fixtureExitObservations": ["<真实停止观察及portBindable=true>"],
  "fixtureCleanupConfirmed": true,
  "policyCleanupConfirmed": true,
  "policy": {
    "status": "PASS_M6_LINUX_POLICY_COORDINATOR",
    "workerExitCode": 0,
    "harnessStopped": true,
    "cleanupErrors": [],
    "controllerCleanupErrors": [],
    "ledger": {"activeRoles": [], "pending": null, "entries": ["<完整八次add/remove哈希链>"]}
  },
  "actorOrder": {"status": "PASS_LOGICAL_ACTOR_LEASE_ORDER", "completed": ["<四阶段完整actor身份>"], "current": null},
  "inputsAndSourcesUnchanged": true,
  "cleanupErrors": [],
  "privateSessionClosure": "DEFERRED_TO_M5_OUTER_GATE",
  "sourceSha256": {"<仓库相对路径>": "<实际SHA256>"}
}
```

上例的 `policy` 仅存在于受限 userns 的 AppArmor 路线。真实 `native-userns` 路线不启动 root worker，stage lease/cleanup 标记 `policyMutations:0`，并使用同一 actor FSM 和独立 main/启动观察。

`policyCleanupConfirmed` 在 scoped 路线要求 worker close 正常返回、退出码为 0 或 2、真实 harness 已停、root 和 controller cleanup errors 均为空、ledger 无 active/pending。最终 PASS 进一步要求 worker 状态 PASS、退出码 0、八次 ledger 重放通过。失败后即使正常回收也不能变为 PASS。

`forcedHarnessCleanup` 或非空 `forcedActorCleanup` 必然阻止 controller PASS。阶段停止观察保留真实 `missing/different/same-stopped` 分类，不能把所有非运行状态伪写成 missing。同 start 的 executable inode/owner 变化属于不明确身份并失败。harness 退出未知时不开始 actor 清理，root 不卸载未知策略。

带端口的 actor 在存活登记时额外保存 `networkNamespace:{device,inode}`。`actorExitObservations[].portReclamation` 和 `fixtureExitObservations[].portReclamation` 保留独立内核证明：目标端口的 before/during/after TCP 行、探针 socket inode、真实 actorBefore/actorAfter、同 namespace、原始截止时间、错误原因。`portBindable:true` 必须由完整 `PASS_LINUX_PORT_RECLAMATION` 返回后才能写入。无目标行时使用普通 bind+listen；仅确证 inode=0、state=06、timerActive=03 的 TIME_WAIT 行时使用 SO_REUSEADDR，始终不启用 SO_REUSEPORT。探针保持监听时必须在 /proc 中精确观察为唯一新 listener，其关闭后的目标行也须复核；无关端口和倒计时变化不参与比较。TIME_WAIT 消失只允许在原始期限内重新读证据，不重试策略 mutation。

执行器在请求 `end-stage` 前先保存完整业务和清理观察，并写 `leaseReleaseStatus:PENDING_CONTROLLER_ACK`；成功 ACK 后为 `CONFIRMED`，失败为 `FAILED`。若 controller 提前终止执行器，raw 的总 result 仍可为 RUNNING，但已完成的清理证据不会只留在内存；这种报告不能满足最终 gate。

## `gate.json`：独立内层门禁

```json
{
  "schemaVersion": 1,
  "kind": "M6_LINUX_SAME_SESSION_ROUNDTRIP_GATE",
  "status": "PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP",
  "platformKey": "linux-arm64",
  "sourceCommit": "<本轮验证提交>",
  "runId": "<本轮run>",
  "runAttempt": "<本轮attempt>",
  "sessionId": "<本轮session>",
  "checks": [{"name": "same-session runtime and complete exact actor/policy cleanup", "passed": true}],
  "roundtripSha256": "<实际roundtrip.json字节SHA256>",
  "controllerSha256": "<实际controller.json字节SHA256>",
  "fixtureReclamation": {"confirmed": true, "source": "independent saved PID/start and port observation"},
  "policyCleanupConfirmed": true,
  "inputsAndSourcesUnchanged": true,
  "compatibilityResult": "PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP",
  "cleanupErrors": [],
  "privateSessionClosure": "DEFERRED_TO_M5_OUTER_GATE",
  "sourceSha256": {"<仓库相对路径>": "<实际SHA256>"}
}
```

`status` 在失败时为 `FAIL`，缺失 raw 的 `compatibilityResult` 为 `NOT_EXECUTED`、`roundtripSha256` 为 null。构造/admission 提前失败时可能仅有 `admission-failure.json`，分配开始后另有 `allocation.json`，不伪造三份完成报告。

## 外层 session 仍须完成

`run-linux-ci.py validate` 串行返回 unpacked → AppImage → M6 退出码。M6 结束之后，现有 `desktop-session.py` 才核 child 退出码和全局策略，再在 finally 正常停止 keyring；外层 xvfb/dbus launcher 的真实退出码仍写回 `private-session.json`。之后 `run-linux-ci.py session` 才生成 `m5-gate.json`，要求正常 keyring 关闭、`outerLauncherExitCode==0`、源文件不变和已完成 AppImage 门禁。

因此 M6 内层不得宣称 session 已关闭，也不能先等待尚不存在的 `m5-gate.json`。release 集成应同时验证同 run/attempt/source 的 M5 外层 gate、private-session 以及上述内层 gate/raw/controller 哈希，缺少任一项就保持 INCOMPLETE/FAIL。此关闭顺序已做源码与本地回归检查，原生联合执行仍须验证。

root 已接入：完整 dual-browser 模式显式启用往返、job 预算增加 21 分钟；smoke 模式保留往返关闭。retention 读取 `<M5 OUT>/m6-roundtrip`，保留 raw、gate、controller、private-session 和 session-context。最终 private-session 记录同一 `sessionId` 和 `sessionContextSha256`，M5 外层 gate 继续以 `privateSessionSha256` 绑定正常关闭结果。release 独立核验这条摘要链、四阶段结果和正常清理；Mac 的 same-raw 规则不变。此接入仍需下一候选的原生验证。
