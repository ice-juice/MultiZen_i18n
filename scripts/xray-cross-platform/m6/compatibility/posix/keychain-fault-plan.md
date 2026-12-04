# Mac 私有 Keychain：K2b 故障注入开发计划

状态：开发文档；本文定义的 fault 入口尚未实现，原生故障矩阵尚未执行。本文不授权运行 Mac 业务或故障注入，不修改现有 helper、lease、CI、工作流或发布资格。

本计划承接 [KEYCHAIN-FIXTURE-PLAN.md](KEYCHAIN-FIXTURE-PLAN.md) 的恢复契约。为便于实施，将 K2 分为正常原生门禁 K2a 和故障恢复矩阵 K2b；这只是工作拆分，不能在 K2a 通过后把 K2 整体标成完成。

## 1. 当前证据与阻断前置

已有 Python 测试用模拟 Popen、durable 写入和进程观察，覆盖登记前后中断、PID 复用、未知身份、固定 exec 过渡、恢复锁超时、guardian 恢复失败等决策。这些不是 macOS 强杀、PTY 或 Keychain 恢复实测。

原生 run `47219574523`、source `4b59930ce77034da50bf44a36bfc4965f16b33190a50f13d88c3371619559db2` 的两个 Mac 架构均有：

- 原 fixture 保持 FAIL，native gate 为 NOT_EXECUTED，`nativeFixtureExecuted=false`。
- `create` 子进程返回 `KEYCHAIN_FIXTURE:INITIAL_APP_COUNT:0`。
- owner 的清理报告、guardian 独立观察及 `recovery.json` 均证明原配置一致、私有文件缺失、自有进程停止。

该 run 的 C 源 SHA256 为 `766f313aa63fd41546066ef316bbbbc637ce107ac5a7a31b31fabe9c7447f96e`，与本地历史提交 `e417797931ae0ba3d8561e7854ccf53ea014eadc` 中原文件匹配。`INITIAL_APP_COUNT` 在原代码第 125 行，`SecKeychainCreate` 在第 126 行。因此它只覆盖创建前自然失败后的恢复复核，未覆盖已创建、已选定私有 Keychain 后的恢复。`abnormalOwnerExit=true` 来自失败清理分支的参数，不是 owner 被杀的证据；本轮 guardian 也没有取得 `OWNER_EXITED_RECOVERY_ONLY` 分支的强杀实证。

原件位于仓库相对目录 `scripts/xray-cross-platform/evidence/m6/keychain-fixture-ci-runs/47219574523/<target>/`。保留这些原始 FAIL，不重写字段或追加新的通过结论。

开始任何 K2b 原生执行前，必须同时满足：

1. 当前候选的 Mac SDK 编译、公开内存/API 及 ACL 结构验证通过；不得为运行 fault 放宽 parser、签名、owner、partition 或权限约束。
2. 同一候选在 `darwin-x64` 和 `darwin-arm64` 的正常 K2a 均通过创建、精确授权/封存、真实 A/B/D safeStorage、未授权拒绝、正常退出及独立恢复。
3. source/run/attempt、A/B/D 完整包、签名、helper 字节、Python launcher/runtime 字节与身份都已冻结。新增 checkpoint 若改变 verifier/helper 源码，须在这一新候选上重跑 K2a，不能借用旧候选通过。
4. 使用一次性专用 runner/account；同一账户一次只有一个 case。任何恢复 UNKNOWN 都停止该账户后续 case，不用 VM 最终销毁代替恢复证明。
5. Root 根据 K2 实测授权具体入口实现和后续执行。本文阶段不启动 native fault 或业务循环。

## 2. 当前入口和实现缺口

现有 `keychain-fixture-ci.mjs` 只支持 `gate / business / recover / business-gate`。`gate` 是正常 K2a；`recover` 只对当前 target 固定环境报告指向的同 job fixture 恢复；其余两个入口不能用于故障矩阵验收。不存在可直接调用的 `fault` 模式。

现有安全约束继续保留：未知 PID/start/UID/executable 不发送信号；未登记启动或进程组中未知后代使清理 UNKNOWN；恢复必须匹配 journal 中允许的状态；既有失败 cleanup 不得删除或重写后重试。

需要单独实现、评审的最小缺口：

- 确定性 checkpoint：目前轮询 journal 不能保证命中 API 成功与 checkpoint 提交之间的空窗，不能用随机 sleep 注入代替。
- 创建身份持久化：`privateIdentity` 目前在整个 create 返回后才写入 journal。文件已经创建但身份未持久化时，删除必须保持 `PRIVATE_DELETE_IDENTITY_UNKNOWN`。若要求该窗口完整恢复，需要 helper 在取得文件身份后先写非秘密、原子且可绑定的创建收据；不能仅凭路径或目录归属删除。
- guardian 活性：当前 `GUARDIAN_LOST` 检查位于 worker 轮询。准备和每个副作用前须有明确检查点，才能验“guardian 已死后不继续写入”。检查不等于 OS 原子事务，检查后至调用间的竞争仍须如实记录。
- 后代登记：worker 已登记不等于所有 Electron/runtime 后代已登记。正向恢复 case 需要持久化完整、稳定的已观察树；未登记后代仍拒绝，不能按名称或 PGID 批量回收。
- 独立 case 状态与输出：现有正常 gate 要求全部 probe 成功及正常 guardian 完成，不能把强杀场景套成正常 gate PASS。case 的原件目录和 reducer 必须独立。

## 3. 四个代表性 case

先用以下四项验收执行器，再扩展 mutation windows。每项使用新 UUID、新私有 Keychain 和独立 probe userData；不使用业务 A-B-A-B/B-D-B 数据，不在失败后调整 ACL 重试。

### KF01：封存后强杀 owner

- 前置：创建/partition/default/search/封存审计已完成；`sealed-ready`、privateIdentity、owner/guardian 身份已持久化；尚未放行应用 worker。
- checkpoint：`sealed.ready.before-worker`，owner 被固定屏障暂停。
- 动作：外部控制器两次复核 owner 的 PID/start/UID/精确映像及源码绑定后发送一次 SIGKILL，确认同一 owner 消失或由父进程取得明确 SIGKILL 退出结果。
- 预期：guardian 走 owner-death 分支，原 fixture 不改成正常通过；其后独立恢复重新确认原配置、私有文件缺失和全部 actor 停止。
- 成功资格：仅 `PASS_RECOVERY_VERIFIED`，不产生 K2a、业务或发布 PASS。

### KF02：已登记 worker 异常退出

- 前置：选定固定 K2 probe worker；完成实际 exec 身份确认以及已观察后代树的 durable 登记；停在 `worker.native-ready.after-actor-journal`，不再允许产生新后代。
- 动作：只向这个 worker 的精确身份发送一次 SIGKILL，不直接杀其后代，用于验证 owner 对已登记残留进程的回收。
- 预期：owner 观察固定 worker 异常并保留原失败，停止其余 probe，恢复配置；独立恢复复核全部角色和端口。
- 补充边界：`worker.registered.before-release` 可作为较早的控制器子用例，但它不能代替真实 worker/后代已启动的 case。无法证明后代完整登记时，不进行正向注入或不授予恢复通过。

### KF03：guardian 单独退出

- 前置：封存成功，owner 停在下一次副作用之前；journal 已绑定 guardian 精确身份。
- 动作：控制器确认并 SIGKILL guardian，再放行 owner 到固定活性检查。
- 预期：owner 在下一次副作用前发现 guardian 丢失，保留失败并执行自己的清理；不得继续 probe 或业务。guardian 原件可能不存在，这必须与已确认的注入相符，不能伪造一份正常 guardian 报告。
- 成功资格：独立恢复实际核验全部资源后，case 可取得恢复资格；正常 fixture 仍失败。若 owner 继续了禁止的写入，即使最终配置恢复，也判此 case 失败。

### KF04：owner 与 guardian 均退出

- 前置：封存及身份收据完整，owner 暂停在固定 checkpoint；控制器不属于任何被测进程组，不持有秘密通道。
- 动作：先确认并终止 guardian，再终止仍停在屏障中的 owner；分别保存两份动作前后身份和信号结果。
- 预期：第三个独立控制器保持运行；确认两者都已停止后，调用固定恢复入口。禁止与存活 guardian 竞争恢复。
- 成功资格：独立恢复的真实状态核验完成；原 fixture 的 RUNNING/FAIL 原件不改写成 PASS。若执行器本身、job 或 VM 消失，无法取得独立证明，则保持 UNKNOWN。

## 4. mutation windows 和追加边界

对 `create / select-default / select-search / restore-default / restore-search` 各设两个固定窗口：

- `intent.persisted.before-call`：允许的前/后状态及 intent 已持久化，API 尚未调用。
- `operation.returned.before-checkpoint`：API 已返回并取得返回元数据，完成状态尚未持久化。

这形成十项有明确命中证据的窗口 case。不能把“调用中的不确定结果”命名为“API 成功后”。C helper 内含多个副作用时，必须给具体原生调用命名，不能只用 Python 外层 `create` 覆盖全部内部步骤。

`create` 至少区分 `keychain-created / settings-set / item-created`。当前缺少创建身份原件的空窗只能按预先声明的 UNKNOWN 负例验收；不得事后将期望恢复 PASS 的 case 改名成“预期 UNKNOWN”。补齐创建收据后才可把相应 case 升为恢复正例。

追加三组边界：

- partition：登记后放行前中断，以及固定 PTY 请求超时/子进程异常。仍检查无回显和固定目标，不采集原始 PTY，不传密码参数。
- delete：先验证私有文件已不再被选择，再分别在删除前和删除返回后中断；仅接受冻结 dev/ino 所属的私有文件，最后独立确认缺失和原配置不变。
- 未登记启动：worker/native-helper 已 spawn、尚未 durable 注册，以及未知后代、丢失 journal/失败 cleanup。期望明确拒绝，不把 EOF、进程可能退出或目录属于本任务当成清理成功。

每个 case 的期望值在执行前冻结。若要求完整恢复，则原状态匹配、精确删除或进程观察任一未知都使该 case 失败。

## 5. 固定接口与控制器协议

建议新增专用入口，名称和参数仍需在实现授权时确认：

```text
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-ci.mjs run --case <固定枚举>
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-ci.mjs recover --case <同一枚举>
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-ci.mjs collect --case <同一枚举>
```

CLI 不接受任意 PID、命令、信号、Keychain 路径或可执行文件。case 配置在租约建立前固定，包含 source/run/attempt/target、caseId、UUID、checkpoint、victim 角色及期望结果。正常 `gate/business` 默认没有 fault 行为；不能用宽泛环境变量切换或在已封存业务里追加注入。

checkpoint 是有界的双向屏障，不是“写一个文件后继续运行”：

1. 被测进程发布 `ready` 原件：case nonce、单调 sequence、精确 phase、actor identity、journal 原字节 SHA、已完成操作与预期副作用状态。
2. 外部控制器验证同源、同 case、目标身份、journal SHA 和实际内核观察，确认目标确实停在该点。
3. 仅执行该 case 固定的一次动作。所有动作前后都重新核对 PID/start/UID/exec，拒绝复用 PID、反向 exec 和未知身份。
4. 注入未发生时，只有匹配 nonce/sequence 的 release 才能继续；控制器失联、重复/错序 ack 或超时都失败。EOF 不表示允许执行下一项副作用。
5. 观测、信号、guardian 等待、独立恢复和采集共享 case 的绝对预算。独立恢复仍不超过现有 300 秒；其余固定预算须由 K2a 实测校准并在首轮准入前冻结，不允许无限轮询或以重试消除失败。

仅在全部 actor 已登记、checkpoint 已确认的前提下发送注入信号。controller 不按名称或 group 结束进程，不修改系统 Keychain 设置来制造“方便的恢复现场”。

## 6. 原件 schema、采集与结果语义

每个 case 使用独立目录 `evidence/keychain-fault/<target>/<caseId>/<executionId>/`。它不能覆盖 `evidence/keychain-fixture/<target>/` 的正常场景原件。运行期仍使用权限受限的 UUID 目录；独立恢复必须验证该固定 case 到目录/config 的映射，不能绕过现有同 run/attempt/source、owner/guardian 已停止的约束。

建议 `case-report.json` 的最小结构如下；示例是未执行状态，不是通过证据：

```json
{
  "schemaVersion": 1,
  "kind": "M6_MAC_KEYCHAIN_FAULT_CASE",
  "scenario": "m6-macos-keychain-recovery-faults-v1",
  "caseId": "KF01-owner-after-seal",
  "context": {"sourceCommit": "<exact>", "runId": "<exact>", "runAttempt": "<exact>", "platformKey": "<native-target>"},
  "executionId": "<new-uuid>",
  "expectedOutcome": "RESTORATION_VERIFIED",
  "status": "NOT_EXECUTED",
  "checkpoint": {"path": "checkpoint-ready.json", "sha256": "<raw-sha256>"},
  "injection": {"path": "injection.json", "sha256": "<raw-sha256>"},
  "originals": {},
  "faultObserved": false,
  "originalFixtureModified": false,
  "restoreVerified": false,
  "privateKeychainAbsenceVerified": false,
  "ownedActorsStoppedVerified": false,
  "businessAcceptanceGranted": false,
  "publicationAuthorized": false
}
```

`injection.json` 必须包含固定动作、动作前后的实际内核身份、信号发送结果、目标停止证据、单调时间及 checkpoint 引用。仅“kill 调用返回成功”不能证明目标退出；仅 `abnormalOwnerExit=true` 不能证明强杀命中。

`originals` 是 `path + sha256` 引用图，至少包含适用且确实生成的 environment、config JSON/plist、original、journal 各 checkpoint 原件、sealed-ready/审计、fixture、cleanup、guardian、recovery，以及固定 worker 报告。缺失文件须显式记录未生成原因，不能补写成功原件。mutable journal 必须在暂停点复制原字节并检查复制前后稳定性；不要只保留运行终点覆盖后的版本。

采集器固定路径白名单、逐文件/总字节上限和 JSON schema。仅保留非秘密元数据与有界错误码；禁止私有 Keychain、业务数据库、密码、密钥、原始 PTY、整个 `.runtime`、任意系统日志或测试包。发布收据不能消费 fault 目录冒充正常业务 proof。

结果必须分开：

- `PASS_RECOVERY_VERIFIED`：固定故障已实际命中，全部规定恢复/缺失/actor 观察通过；资格仅限本 case。
- `EXPECTED_FAIL_CLOSED_UNKNOWN`：预先定义的未知状态负例确实被拒绝。`restoreVerified=false`，不算恢复 PASS，不允许在该账户继续 case，也不计入正常 K2/业务通过。
- `FAIL_INJECTION_NOT_CONFIRMED`：没有命中 checkpoint、信号/身份不明确或提前自然失败；不能算故障矩阵覆盖。
- `FAIL_RECOVERY_UNKNOWN`：期望完整恢复，但任何资源状态、删除身份、进程归属或独立报告未知。
- `NOT_EXECUTED`：前置未满足、未开始注入或没有运行。

矩阵汇总分别统计已执行、故障命中、恢复证实和预期 UNKNOWN 数量。不得用一个总 PASS 掩盖尚未恢复的路径。原 fixture FAIL/RUNNING 和原 native gate 状态保持原样。

## 7. 最小开发顺序与退出条件

1. **文档冻结（当前）**：确认四个代表性 case、mutation 清单、UNKNOWN 语义和源绑定范围。退出条件是 root 根据 K2 实测授权后续实现；本阶段无原生动作。
2. **独立 schema/reducer/collector**：先做纯逻辑和少量假文件测试，覆盖错 case、错 source、重复/错序 checkpoint、PID 复用、原件 SHA 改变、缺失恢复和禁止上传项。不能用 synthetic PASS 替代 native。
3. **checkpoint 与登记收据**：按最小边界加入固定屏障；补 guardian 活性、创建身份和必要后代登记。正常路径保持原有权限/执行行为，所有新增文件纳入冻结来源。明确哪些空窗仍只能 UNKNOWN。
4. **同候选 K2a 重验**：先通过 SDK/内存 API，再通过两个架构正常门禁；失败就停在 K2a，不为了 fault 放宽验证或进入业务。
5. **四个代表性 case**：每次新 fixture，先验证执行器确实命中，再验独立恢复。任何 unexpected UNKNOWN 阻断其后依赖工作。
6. **mutation/PTY/delete 矩阵**：补齐第 4 节预先冻结的窗口，不把未命中或自然失败计入覆盖。两个架构各自判定。
7. **原件复审**：独立 reducer 只读原件重新计算所有引用、身份和恢复结论；正常 K2、故障恢复、业务兼容和发布资格分别保留。

业务 K3 的准入仍由 root 根据正常 K2 与所要求的 K2b 恢复覆盖决定。此文档及已有创建前自然失败恢复证据都不能提前解除该阻断。
