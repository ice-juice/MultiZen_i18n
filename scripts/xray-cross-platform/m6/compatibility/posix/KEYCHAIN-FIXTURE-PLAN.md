# M6 macOS 私有 Keychain fixture 开发方案

状态：**root 已评审同意第 8 节的六项范围选择，进入 K1/K2 实施；尚无原生 fixture 通过证据。** 不改变现有 M0/M6 探针的结果；后续原生运行和 K3 接入由 root 统一安排。

## 1. 结论及验收范围

可以实施一个**原生 macOS 临时测试账户中的、显式预置密钥项的真实 Keychain 兼容性 fixture**。它继续使用 Electron 的真实 `safeStorage`、相同 UID 和同一个私有 Keychain，业务数据仍由真正的 A/B/D 应用通过既有公共接口保存，最终凭据必须通过真实认证流量验证。

这需要两项明确的测试范围选择：

1. 在 A 的首次**业务保存**前，由 fixture 预置 `MultiZen Safe Storage` / `MultiZen Key` 通用密码项，并在准备期完成已验证 A/B/D 的精确代码身份授权。A 不负责创建这个系统密钥项。
2. Electron 没有指定 Keychain 文件的公开参数，底层查找传入 `NULL`。因此使用临时的**账户级 user-domain 默认 Keychain/搜索列表租约**。有效搜索列表仍可能包含系统自动合入的 common 列表；验收保证“第一匹配是私有密钥项”，不把它描述为进程级或严格单文件搜索隔离。[E1][E2][C1][A1]

| 本 fixture 可以验收 | 必须单独保留的未验收范围 |
| --- | --- |
| 已预置系统密钥的同账户 A → B → A → B 数据兼容性 | 空 Keychain 中由应用首次创建系统密钥 |
| 相同私有密钥项下 B → D → B 的禁用/恢复行为 | legacy 无后缀密钥项的迁移、删除及冲突 |
| 精确 ad-hoc A/B/D 构建的真实加解密、认证、失败关闭与清理 | 用户既有 login 项、真实安装升级、Developer ID、Gatekeeper、公证或免提示承诺 |
| 准备期一次配置、封存后不改授权的兼容性 | 任意未来构建自动获得授权，或其他同 UID 进程不能进行账户管理 |

M0 README 的“使用原 CI 账户 Keychain，不 unlock/更改默认项”描述的是原探针环境。本方案是**独立命名的 M6 fixture 场景**，不能回写原场景为 PASS，也不能把旧失败证据覆盖掉。

## 2. 已有实测证据与源代码结论

`evidence/m6/posix-roundtrip-ci-runs/47161264206/darwin-x64/roundtrip.json` 对应 candidate `72c16908354f107f72b1828f68781f71013f982ad71774b35bc3a0bb315b557d`：真正 A 的启动、首窗口、bridge、纯账户身份探针通过；UID/EUID 为 501；没有 mock Keychain 或 password-store 开关。单次 `native-storage-availability` 在 10 秒后超时，`available=null`，结果未知。经 PID/start/executable 前后核对的采样显示主线程阻塞于 `SecKeychainFindGenericPassword` 的数据读取路径；同时出现 SecurityAgent 窗口，但其标题为空。**能够确认原生检索阻塞，不能确认具体提示文案或精确 ACL 原因。** 强制清理成功不使兼容性通过。该场景仍 FAIL；ARM 缺少执行容量的场景仍 NOT_EXECUTED。

已对 Electron v33.4.11 完整源码包中的所有 patch 检查目标文件引用，只有 `feat_ensure_mas_builds_of_the_same_application_can_use_safestorage.patch` 修改 `keychain_password_mac.mm`。该版本固定 Chromium 130.0.6723.191。[E3]

- Electron 的基础 service/account 为 `<appName> Safe Storage` / `<appName>`；非 MAS 构建优先查找带 ` Key` 后缀的 account。[E2][E3]
- 后缀项存在就返回；非 `errSecItemNotFound` 的错误直接失败。后缀项不存在才查 legacy 项，迁移成功会删除 legacy 项。更需注意：补丁末尾“新建带后缀项”的注释与实际传参不一致，fresh 分支仍把无后缀 `GetAccountName()` 传给 `AddRandomPasswordToKeychain`。不能把空 Keychain 作为已证明绕过迁移的替代方案。[E3][C2]
- Chromium 密钥材料是 16 个随机字节的 Base64 字符串；`isEncryptionAvailable()` 自身会触发获取密钥。预置同格式随机值是在 OS 密钥层准备测试材料，不是 mock、basic storage 或手写业务密文。[C2][C3]
- 默认/搜索列表是账户共享状态。Apple 公开源码把有效列表按 **dynamic → user(saved) → common** 拼接。`security list-keychains -d user` 不能独立证明有效搜索范围。[A1]
- 普通 trusted-app ACL 和 partition 校验是两层条件。对未落入 Apple/Developer ID 分类的有效签名，参考实现的 partition 是 `cdhash:<SecCodeInfoUnique>`；ad-hoc 构建需原生核对这一前提。只配置 trusted-app 列表仍可能触发 partition 访问失败。[A8]

Apple 源固定到 `db15acbe6a7f257a859ad9a3bb86097bfe0679d9`；原 18 份缓存已逐字节复核匹配固定 URL。该开源实现用于指导方案，**不等于正在运行的 macOS Security.framework/securityd 二进制已被逐字验证**；所有关键行为仍设原生门禁。来源字节与归档摘要见 `keychain-fixture-source-manifest.json`。

## 3. 组件与调用边界

新增代码只放在 `m6/compatibility/posix/`，不改产品加密路径、A/B/D 包、M0 探针、发布权限或已有 workflow。本节文件名是计划，不表示已交付代码。

| 组件 | 责任与固定操作 |
| --- | --- |
| `mac-keychain-fixture.c` | 链接系统 Security/CoreFoundation；`inspect`、`prepare`、`audit`、`restore`；只接受自有 run manifest 与明确 Keychain 引用，不提供任意命令代理 |
| `mac-keychain-lease.mjs` | 创建唯一 run 目录、账户级互斥、写前日志、看护进程、超时、阶段前后审计及证据聚合 |
| `mac-keychain-partition-pty.py` | 只执行固定 `/usr/bin/security set-generic-password-partition-list`；无回显 PTY 传入临时 Keychain 密码；记录退出码及经过白名单筛选的结果 |
| `mac-keychain-denied.c` | 独立 ad-hoc 负向探针；没有解密授权；只对指定自有项尝试读取，禁止交互，结果只输出 OSStatus 与字节是否返回 |
| `keychain-fixture-contract.mjs` | 纯报告判定、来源绑定、固定状态机、exact A/B/D 身份集合、恢复成功条件 |

不导入 `SecTrustedApplicationPriv.h`，不自行调用 `SecTrustedApplicationCopyRequirement`、`SecTrustedApplicationValidateWithPath` 或 `SecKeychainItemSetAccessWithPassword` 等非公开接口。系统 `security` 工具负责其支持的 partition 命令；fixture 不复制其内部 SPI 实现。[A7][A9]

## 4. 准备步骤：A 首次业务保存之前完成

### 4.1 先确定可授权的代码身份

1. 同一 job/attempt 中先完成 A、B，以及需要参加本次 B-D-B 时的 D 的构建和已有 bundle/source/native gate；然后才允许创建 fixture。没有完整 D 构建收据时，集合只能是 A/B，本次不能运行 D；以后增加 D 必须新建 fixture，不能在循环中追加。
2. 对每个最终 bundle 做原有完整文件摘要、签名、原生架构、appId、appName、Electron 版本校验；用 `SecStaticCodeCheckValidity` 严格验证资源与嵌套代码，同时用公开 `SecCodeCopySigningInformation`、`SecCodeCopyDesignatedRequirement`、`SecRequirementCopyData/CopyString` 记录实际运行架构的 CDHash 与 requirement blob 摘要。[A6]
3. 此方案仅接受已验证的 ad-hoc 身份，DR 必须绑定本次实际 CDHash（可为所支持切片的明确有限集合）；不接受 identifier-only、任意证书同团队、unsigned 兼容匹配或未来路径占位符。精确 requirement 相同的字节副本可能同样通过，不声称信任由文件路径独占。
4. `SecTrustedApplicationCreateFromPath` 使用应用 bundle 路径构造引用。它内部读取 designated requirement；**`SecTrustedApplicationCopyData` 返回的是路径，不能作为 requirement 序列化或身份摘要。**[A7]

### 4.2 建立恢复能力后才能接触账户设置

1. 仅运行在一次性原生 hosted macOS job，同一非 root UID；不得并行运行其他会修改该 UID Keychain 设置的测试。记录 OS build、UID/EUID/HOME、来源 candidate、job/attempt、工具摘要、精确 PID/start。
2. 原生 `flock` 保持一个账户级租约，创建 mode 0700 自有目录和持久化 mode 0600 写前日志。独立 guardian 在任何创建/设置调用前确认已经持有恢复快照并能在父进程退出后继续运行。
3. 在 **SecKeychainCreate 之前** 用 `SecKeychainCopyDomainDefault(user)`、`SecKeychainCopyDefault`、`SecKeychainCopyDomainSearchList` 及 `SecKeychainCopySearchList` 记录 user/default/effective、common、system、dynamic 的有序身份。包含规范路径、文件身份、API 状态，而不是只有展示文本。初版不支持“原默认缺失/无法恢复”的账户，遇到此类状态立即停止。[A2]
4. 所有旧文件仅检查元数据，不读取旧密码，不修改 login 项、其 ACL、密码、锁定状态或 timeout。创建可能附带加入搜索列表，故也作为带写前日志的账户状态变更处理。

### 4.3 创建私有密钥项及精确授权

1. 原生 helper 生成独立随机 Keychain 密码及 Base64(16 随机字节) 的 synthetic safe-storage 主密钥。二者只保留于受控内存/继承匿名管道；不进入 argv、环境变量、日志、报告、普通磁盘临时文件或 CI artifact。报告也不输出它们的可重放内容。
2. `SecKeychainCreate` 传显式路径、随机密码、`promptUser=false`；使用返回引用取得真实规范路径，确认属于刚创建的目录且无链接/既有目标。仅对这一个新 Keychain 解锁、设置覆盖本次测试预算的无超时策略；不触及 login Keychain。[A2]
3. `SecAccessCreate` 显式传入 A/B[/D] 的 trusted-app 数组；枚举其所有 ACL。标准构造包含 unrestricted ENCRYPT 条目，必须在**持久化项之前**用 `SecACLRemove` 去掉，并把有限权限条目收窄为本场景需要的 DECRYPT。拒绝含 ANY、空授权集合（可能等价 ANY）或未知授予结构的项。owner/CHANGE_ACL 与密码管理能力另行记录，不把它伪称为只存在三种系统主体。[A3][A4]
4. 用 `SecKeychainItemCreateFromContent(kSecGenericPasswordItemClass, ..., explicitPrivateKeychain, restrictedAccess, ...)` 创建唯一项：service=`MultiZen Safe Storage`、account=`MultiZen Key`、随机 run label；同一个文件中不得存在第二个同名项，也不创建无后缀 legacy 项。[A5]
5. Securityd 可自动为创建者写入 partition，因此**在 prepare 状态中**对这个新项配置 partition；不把它留给第一次应用读取时自动扩充。唯一允许的命令模板为：

   ```text
   /usr/bin/security set-generic-password-partition-list
     -a "MultiZen Key" -s "MultiZen Safe Storage" -l "<exact-run-label>"
     -S "cdhash:<A>,cdhash:<B>[,cdhash:<D>]" "<exact-private-keychain>"
   ```

   显式路径和三个选择条件必须经 helper 与 manifest 核对，准备前后都验证只匹配一个自有项。不得省略文件参数或扩大查询。该工具用 Keychain 密码管理 partition，其本身不加入最终 DECRYPT/partition 信任集合。[A9]
6. 不传 `-k <password>`。由隐藏 PTY 子进程启动固定工具，等待精确的 `password to unlock <path>:`，检查从属终端 ECHO 已关闭后，经专用继承管道取得密码再写入 PTY；关闭输出回传中的任何原始终端流。多次提示、ECHO 状态不明、命令超时或错误都直接 FAIL。Apple 工具的此路径使用 `getpass()`；PTY 的具体行为必须在原生预验收中确认，不能以 Windows 单测替代。[A9]
7. 立即读回并验证最终 partition **恰好**为已验 A/B[/D] 的 CDHash 集合。禁止 `-A`、`apple:`、`apple-tool:`、`unsigned:`、宽泛 `teamid:`，也不保留 helper 的 CDHash。不以成功退出码代替读回。

### 4.4 审计真实 ACL 身份，选定搜索路径并封存

1. `SecKeychainItemCopyAccess` → `SecAccessCopyACLList` → `SecACLCopyAuthorizations/Contents` 审计授权、owner、prompt、integrity/partition 条目。partition/integrity 的 `applicationList=NULL` 是它们的数据表示，不能误判为普通 DECRYPT allow-all；必须先识别 authorization/subject 类型。[A3][A4][A8]
2. 为验证**实际写入的** signed requirement，而不只是路径，使用公开但已弃用的 `SecAccessGetOwnerAndACL` 获取 CSSM subject 结构，采用限定深度/节点数/字节数的只读 parser。只接受审定的 threshold、KEYCHAIN_PROMPT、CODE_SIGNATURE、PARTITION/integrity 形态；从 CODE_SIGNATURE 中提取 requirement datum，用公开 `SecRequirementCreateWithData` 验证，并与创建前的 A/B[/D] requirement blob 逐字节比较。拒绝只有 legacy SHA1/path、额外 requirement/auxiliary blob、额外 trusted identity、ANY 或无法解释的结构。源中该编码在 [A7]；未知新 macOS 表示就 FAIL，不偷偷放弃核对。
3. 用 `SecKeychainSetDomainDefault(user, private)` 和 `SecKeychainSetDomainSearchList(user, [private])` 设置用户域。每次调用前写 durable intent，后读取确认并提交 checkpoint。**不修改 common/system/dynamic。**[A1][A2]
4. 新 helper 进程重新读取全部域及 effective 列表：dynamic 必须为空、private 必须是 effective 首项；其后的 common/system 来源按初始快照准确记录且不得变更。如果 root 要求严格 `effective=[private]`，则必须原生确认为真，否则在此 FAIL；不能删系统域来满足要求。
5. 用 `SecKeychainFindGenericPassword(NULL, service, account, NULL, NULL, &item)` 进行**不取密码数据**的首匹配检查，再用 `SecKeychainItemCopyKeychain` 比较返回文件身份。Apple 实现只在 passwordData/passwordLength 任一非 NULL 时调用 `getData()`，故此处两者都必须为 NULL。[A2][A5]
6. 保存非秘密的 sealed baseline：文件身份、精确 item 属性与唯一性、实际 requirement 集合、partition、owner/权限、默认域和有效顺序。封存后不改密钥、授权、unlock 策略或列表。无需固定整个 Keychain 数据库字节摘要；系统可有合法元数据/记账变化。

## 5. 原生门禁和真正业务循环

先在与业务循环独立的临时 probe userData 中，用最终精确 A/B[/D] 包分别执行真实 safeStorage 可用性以及内存 nonce 的 encrypt/decrypt 自检；使用相同 UID 和已封存 Keychain，不添加 mock/basic 或替换 API。每次只发一个有界探针，超时后不重试；所有 PID/start、实际参数、窗口、Keychain 状态按已有诊断方式留证。完整关闭这些探针进程后，才创建一次真正业务 userData，启动 A 首次业务保存。预验收产生的临时数据库不能进入主循环。

同时运行独立 denied helper，证明未授权 ad-hoc code 的同名项读取被拒绝。它的独立进程先 `SecKeychainGetUserInteractionAllowed`，临时关闭**自身进程**的交互并在退出前恢复；不修改 A/B/D 或账户的授权设置。[A2] 其签名必须与 allowlist 不同，输出不得包含数据。仅 `errSecAuthFailed` / `errSecInteractionNotAllowed` 等明确拒绝可作为负向通过；`errSecItemNotFound`、超时、崩溃、未知状态或返回任意字节都不能通过。负向检查后重新验证已授权 A/B 的可用性，以排除“Keychain 全局不可用导致误判拒绝”。这不是对恶意同 UID 管理员、root 或所有可能程序的完整隔离证明。

业务循环沿用现有四阶段约束、认证 witness、公共 API、真实 runtime generation、ciphertext 辅助快照与清理观察。B-D-B 可在同一外层 fixture lease 内使用自己的独立业务 userData；必须先准备完整 D，且两条链顺序执行，Keychain 封存值一致。每个启动前、业务保存后、正常关闭后，重新验证配置/授权/item 身份；任何变化都使整个场景失败。

主验收必须同时满足：

- A → B → A → B 的真实认证、引用/启用意图保留、unsupported/fail-closed、B 恢复；或对应 B-D-B 的全部独立条件。
- 运行时无 mock/basic，UID/EUID/HOME、appName/appId、实际签名和原生架构正确。
- A 的首次业务凭据确由其公共接口写入；后续版本没有 harness 恢复/改写数据库或替换密钥。
- Keychain fixture 原生预门禁、循环中的所有审计和最终恢复均通过。

出现授权窗口只记录其事实，不自动点击、不扩大 ACL，不将新的私有 Keychain 反复重建到成功。密钥被删除、失去首匹配、出现 legacy 迁移、partition 变化、重新签名、默认设置漂移均停止后续依赖步骤。

## 6. 清理及恢复契约

状态机：`INSPECTED → RESTORE_ARMED → CREATED → ITEM_PROVISIONED → SEARCH_SELECTED → SEALED → RUNNING → STOPPING → RESTORING → CLEANED`。每个可见副作用前写 intent 与预计的前/后状态；guardian 可识别“写入已完成但 checkpoint 未完成”的中断。API 没有账户配置的原子 compare-and-swap；互斥和一次性专用账户是必要前提，前后读取只用于检测干扰，不能声称消除了所有竞争。

1. 先用既有精确 PID/start 证据停止所有 fixture 拥有的 A/B/D、runtime、probe、security PTY 和网络角色。未知进程归属不得按名称批量终止。异常强停可帮助恢复，但相应业务阶段仍 FAIL。
2. guardian 在恢复前读取当前默认/搜索列表，只有它与 durable journal 某个明确拥有的前/后状态匹配时，才恢复对应旧 user-domain 值。发现外部未知修改就记录 `FAIL_CLEANUP_UNKNOWN`，不盲目覆盖；停止依赖工作。
3. 先恢复原 user default，恢复原 user search 的**完整顺序**，由新独立 helper 读取确认。确认 common/system/dynamic 未变，以及 effective/default 与初始快照一致。旧默认项无法访问、顺序无法证明、API 超时都不是清理成功。
4. 确认私有文件已不在任何默认/搜索引用中且所有自有进程退出后，仅对经过文件身份复核的自有 Keychain 调用 `SecKeychainDelete`。验证文件/登记缺失并再次核对原设置。不要直接递归删除含未知文件的目录，不对 login 文件执行删除。[A2]
5. 擦除尚存内存秘密、关闭 FD、释放锁；仅上传白名单报告与既有环境绑定文件。秘密 Keychain、用户数据库、密码、PTY 原始流、测试包和整个 `.runtime` 目录不得上传。

正常完成也必须具备独立恢复报告。取消 job、硬超时、机器消失、guardian 未返回、恢复或删除未知都保持 FAIL/UNKNOWN，不因为 hosted VM 最终销毁就写成 cleanup PASS。故障注入使用额外的新 fixture；不在已开始的业务循环里修改授权重试。

## 7. 交付顺序、测试与报告

1. **K1 本地契约与只读身份/ACL parser**：源绑定、路径/文件身份、有限 parser、报告 reducer、写前日志；测试额外 trusted identity、legacy-only、ANY/空权限、错误 partition、未知结构、来源变化、默认状态漂移和不完整清理。Windows 结果仅代表纯逻辑，不代表 Keychain 可用。
2. **K2 原生单独 fixture 门禁**：每个 Mac 架构分别构建 helper；在非产品 userData 完成创建、精确授权、A/B[/D] 实际 safeStorage、未授权拒绝、首匹配与恢复。需要对每个可见设置写入前/后、PTY 超时、父进程退出及不一致日志测试恢复。只能在 K2 通过后运行业务。
3. **K3 集成现有循环**：root 审核的新 candidate 中，外层 lease 包住现有 roundtrip/disabled runner；在两条链之前统一准备已知 A/B/D，在两条链之后统一恢复。保留旧“普通账户 Keychain 场景”的失败，使用新的场景 ID，不能覆盖结果。
4. **K4 证据归档**：同一 sourceCommit、runId、runAttempt、平台、包摘要、helper 来源、lease identity、封存 ACL/partition/首匹配与所有 stage/cleanup 绑定；Mac x64 与 ARM 分别判定。尚未排到 runner 的目标仍 NOT_EXECUTED。

建议场景 ID：`m6-macos-preprovisioned-private-keychain-v1`。新增关键报告字段：

```json
{
  "scenario": "m6-macos-preprovisioned-private-keychain-v1",
  "fixtureStatus": "NOT_EXECUTED",
  "nativeStorage": "real-electron-safeStorage",
  "safeStorageItemProvisionedBeforeBusinessSave": true,
  "applicationFirstSystemItemCreateCovered": false,
  "existingLoginItemUpgradeCovered": false,
  "developerIdNoPromptCovered": false,
  "searchScope": "private-first-match-with-observed-effective-list",
  "allowedCodeIdentities": [],
  "sealedAudit": null,
  "unauthorizedReadProbe": null,
  "businessCompatibility": null,
  "restoreVerified": false,
  "privateKeychainDeletionVerified": false
}
```

最终通过条件是 `native fixture gates && business gates && unchanged sealed policy && restoreVerified && privateKeychainDeletionVerified`，其中任意缺失/未知即失败。当前方案文件不提供任何这类 PASS 证据。

## 8. 评审决定与明确退出条件

推荐评审同意：①显式预置 synthetic 系统密钥项；②一次性账户的临时默认/user 搜索列表租约；③私有首匹配而非严格单文件有效列表；④只对新项准备期设置精确 CDHash partition；⑤原生门禁失败即停止；⑥系统 `security` 工具无回显 PTY 与公开但弃用的 CSSM 只读审计。

若要求“不改变账户默认或搜索列表”“effective 必须只有私有文件但 common 非空”“禁止预置系统密钥项”或“任何阶段都不能配置新项 partition”，本方案无法同时保证未修改 Electron 的 NULL 查找落到私有项且无交互。在这些更严格条件下，应记录设计不满足，保留当前兼容性失败，不回退到 mock/basic/宽 ACL，也不宣称代码层面已经解决。

上述六项选择已完成 root 评审，已授权按 K1 → K2 → K3 实施。先交付独立 fixture 和原生门禁，再接入两条业务链；不将预置系统密钥场景算作首次创建或用户 login 项升级验收。现有产品 CI 完成前，不为本方案推送 candidate 或取消 run。

## 9. 固定来源

引用为公开版本源码；函数/编码的适用性须由原生门禁验证。Apple 链接固定相同 commit。清单保存文件字节摘要，便于复核。

- [E1] [Electron safeStorage：macOS availability 与 encrypt/decrypt](https://github.com/electron/electron/blob/v33.4.11/shell/browser/api/electron_api_safe_storage.cc#L21)。
- [E2] [Electron appName 对 service/account 的配置](https://github.com/electron/electron/blob/v33.4.11/shell/browser/electron_browser_main_parts.cc#L538)。
- [E3] [Electron 33.4.11 DEPS](https://github.com/electron/electron/blob/v33.4.11/DEPS#L4)、[唯一改动该查找文件的 MAS patch](https://github.com/electron/electron/blob/v33.4.11/patches/chromium/feat_ensure_mas_builds_of_the_same_application_can_use_safestorage.patch#L23)。
- [C1] [Chromium NULL Keychain 查找/创建](https://github.com/chromium/chromium/blob/130.0.6723.191/crypto/apple_keychain_mac.cc#L56)。
- [C2] [随机主密钥与原始查找实现](https://github.com/chromium/chromium/blob/130.0.6723.191/components/os_crypt/sync/keychain_password_mac.mm#L41)。
- [C3] [真实 OS 密钥派生/缓存](https://github.com/chromium/chromium/blob/130.0.6723.191/components/os_crypt/sync/os_crypt_mac.mm#L90)、[availability 触发](https://github.com/chromium/chromium/blob/130.0.6723.191/components/os_crypt/sync/os_crypt_mac.mm#L221)。
- [A1] [有效列表的 dynamic/user/common 合并及设置行为](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/StorageManager.cpp#L1058)。
- [A2] [创建、删除、默认与域 API](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecKeychain.h#L299)、[无数据检索/进程交互设置实现](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecKeychain.cpp#L815)。
- [A3] [标准 Access 的 owner、unlimited ENCRYPT 与 trusted limited 条目](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/Access.cpp#L85)、[公开 ACL/owner API](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecAccess.h#L120)。
- [A4] [SecACLRemove/CopyContents/UpdateAuthorizations](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecACL.h#L88)、[NULL app list 与 integrity 的实现](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecACL.cpp#L134)、[PARTITION 被解析为 integrityForm](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/ACL.cpp#L418)。
- [A5] [显式 Keychain/initialAccess 的项创建与 CopyKeychain](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecKeychainItem.h#L170)。
- [A6] [公开代码签名信息、DR 与 CDHash](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_codesigning/lib/SecCode.h#L307)。
- [A7] [CreateFromPath 构建签名验证器](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/TrustedApplication.cpp#L58)、[OSXVerifier 读取 DR](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_cdsa_utilities/lib/osxverifier.cpp#L43)、[CopyData 只给路径](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecTrustedApplication.cpp#L63)、[private declarations](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_keychain/lib/SecTrustedApplicationPriv.h#L40)、[CSSM CODE_SIGNATURE 中实际 requirement datum 编码](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/OSX/libsecurity_cdsa_utilities/lib/acl_codesigning.cpp#L53)。
- [A8] [进程 partition 分类及 cdhash](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/securityd/src/clientid.cpp#L187)、[独立 partition 校验/动态扩充](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/securityd/src/acls.cpp#L112)、[创建时加入创建者 partition](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/securityd/src/localkey.cpp#L85)。
- [A9] [系统工具 generic-password partition 参数及显式文件查询](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/SecurityTool/macOS/keychain_find.c#L1435)、[新集合写入和密码保护的内部调用](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/SecurityTool/macOS/keychain_find.c#L1691)、[getpass 密码提示](https://github.com/apple-oss-distributions/Security/blob/db15acbe6a7f257a859ad9a3bb86097bfe0679d9/SecurityTool/macOS/keychain_utilities.c#L1192)。
