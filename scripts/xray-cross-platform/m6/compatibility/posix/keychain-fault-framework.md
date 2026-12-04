# K2b 本地框架交付边界

更新：完整 intake、生产 adapter 和原件独立复算现已实现，当前状态及工作流契约见 [keychain-fault-execution.md](keychain-fault-execution.md)。下文保留早期模块交付边界记录，其中“入口未激活/缺 production adapter”的描述已被新文档取代；原生 fault/business 仍未执行。

本文件记录 `keychain-fault-plan.md` 第 2–3 步的独立模块实现，不是原生故障通过记录。当前原生入口明确返回 `NOT_EXECUTED / FAULT_NATIVE_ENTRY_NOT_ACTIVATED_K2A_AND_SHARED_INTEGRATION_REQUIRED`，且在创建目录、租约、进程或访问 Keychain 前拒绝。工作流没有增加 fault 激活；正常 gate/business、发布资格与已有原始失败不变。

## 已有模块

| 模块 | 本地可验证的职责 |
| --- | --- |
| `keychain-fault-contract.mjs` | 四个固定 case、固定目录、source/run/attempt/架构、精确 actor 身份、动作时两次观察、原失败和恢复资格分离 |
| `keychain-fault-admission.mjs` | 两架构正常 K2a 原件引用图；当前 job 正常 K2a 和当前 A/B/D 完整包重新检查；同候选源码闭包 |
| `keychain-fault-controller.mjs` | 只从暂停点 journal 推导 victim，固定 SIGKILL；拒绝未知进程/后代、旧 checkpoint、PID 复用、过期观察及 controller 进入被测进程组 |
| `keychain-fault-checkpoint.py` | 默认关闭的 30 秒 nonce/sequence 双向屏障；核验暂停点私有文件身份与 journal；只 reap 已有子进程；不发信号、不调用 Keychain API |
| `keychain-fault-child.py` / `keychain-fault-worker.mjs` | KF02 固定 Python→Node 启动屏障和真实 A 应用 readiness 实现；固定 fresh userData、真实 safeStorage、后代观察；未执行原生验证 |
| `keychain-fault-ci.mjs` | 可注入模拟 I/O 的完整 case 状态机、新 UUID/nonce/config、先停止 owner/guardian 再恢复、未知恢复停止账户后续 case；没有生产 native adapter |
| `keychain-fault-collect.mjs` | 固定原件名单、逐文件 2 MiB/总量 16 MiB、缺失原因、原字节 SHA；不遍历目录、不复制 Keychain/业务数据/包/PTY |

四个 case 的 controller 和整个 case 状态机均有模拟成功/失败验证；这些模拟只说明决策协议，不说明 macOS 的强杀、原生 Keychain 恢复或后代稳定性已经成立。`PASS_RECOVERY_VERIFIED` 永远不赋予 K2a、业务或发布资格。`writeIntentApiWindowsCovered` 固定为 `false`。

## 两类 K2a 前置

跨架构准入要求同一候选的 `darwin-x64`、`darwin-arm64` 正常 K2a 和独立恢复原件通过，且冻结的实现源码相同。未来 intake 的固定位置为 `.runtime/keychain-fault-admission/<sourceCommit>/`，manifest 只列 `PROOF_FILES` 中固定原件名称及其 SHA256，不接受调用方传入路径。当前没有 artifact 下载/可信原件入库 producer，也没有任何生成“双平台已通过”凭据的替代入口。

当前 fault job 还须先完成自己真实 A/B/D 包的正常 K2a。新 case 保留这个 job 的包路径与随机签名字节，每次复查完整包、签名、helper、Python launcher/runtime、Node、源码和配置。另一个架构或旧 runner 的物理路径不能用来给当前机器创建租约。

## 尚未接通或尚未验证

1. 正常 K2 创建权限/创建身份修复已由其所属任务提交为 `9b6693d`，尚需原生验证。收到的新原生 `PRIVATE_KEYCHAIN_PERMISSIONS:0` 和 `PRIVATE_DELETE_IDENTITY_UNKNOWN` 必须保持失败/UNKNOWN，不能借本地框架解除前置。
2. 默认关闭 checkpoint、guardian 活性、KF02 固定 worker 和内部 case/UUID recovery scope 已在创建修复后重放。合并保留其六个创建/身份/删除函数的 AST、规范化配置摘要和 `creationPermissions`，未修改 C、固定 `secure-created` 或原始失败。原暂存补丁仍保留在任务私有 `.runtime`，没有删除。所有 fault 代码与测试已加入正常 K2a 冻结源码集合；这要求最终新候选重新验证 K2a。
3. 创建 intent/identity 两份受限 XML 原件已加入固定采集名单；恢复前 fixture 原字节另存，便于核查任何恢复后的改写。完整原件 schema、可信 artifact intake、独立原件复算接口仍需补齐。Native adapter 还须提供真实受限文件写入、固定位置信号、helper/源码/签名字节复查、账户阻断 marker 和统一总预算；不能把模拟 I/O 或 config 中的准入布尔值当成可信凭据。
4. 尚未将 `run/recover/collect` 接到任何生产 adapter；CLI 当前始终拒绝原生激活。必须先在包含最终接线的新候选上通过两个架构 K2a，再由 root 确认后启用原生故障执行。
5. KF02 的真实应用/后代在固定屏障中的稳定性、Python/Node monotonic 时钟的共同原点、暂停时 reaping、实际权限和独立恢复耗时都需要原生验证。任何不确定的 actor 保持 UNKNOWN，不按进程名/进程组收割。
6. 十个 write-intent/API mutation windows、partition/PTY/delete 扩展和未登记启动负例的原生矩阵均未覆盖。此实现不自动扩展到这些窗口。

## 本地验证

以下命令只运行协议/模拟 I/O 测试，不执行 native worker。使用已固定的 Node 22.23.5 和 Python 3：

```text
node --test scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-contract.test.mjs scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-controller.test.mjs scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-admission.test.mjs scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-collect.test.mjs scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-ci.test.mjs
python -B scripts/xray-cross-platform/m6/compatibility/posix/test_keychain_fault.py
```

覆盖固定四 case、拒绝缺 K2a、两架构同实现/当前 job 包复用、PID/start/UID/exec 变化、未知 group actor/后代、错 nonce/sequence/原件 SHA、checkpoint replay/timeout、信号返回但退出未知、原 fixture 被篡改、恢复 UNKNOWN、白名单与大小限制。没有 Mac/fault/business 原生执行。

共享接线后的本地回归为 59 项 Node（含正常 fixture/恢复/hooks/业务资格，以及 19 项 fault 测试）、36 项既有 Python 创建/租约测试、8 项 fault 屏障/活性测试。该计数不代表原生通过；worker 和 child 仅做语法检查。
