# K2b 完整执行与原件契约

状态：固定入口、可信 intake、生产 adapter 和独立原件 reducer 已实现；仅本地协议、模拟 I/O 和元数据测试，未执行 Mac 原生 fault/business。最终源码候选必须先通过两个架构正常 K2a；旧候选证明不能用于新源码。macOS 13 仍待实机验证。本文取代 framework 文档中早期“入口未激活”的状态描述。

## 固定入口与两次运行

```text
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-intake.mjs export
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-intake.mjs intake
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-ci.mjs run --case <固定case>
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-ci.mjs recover --case <固定case>
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-ci.mjs collect --case <固定case>
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fault-reduce.mjs verify <darwin-x64或darwin-arm64> <固定case> <UUID>
```

固定 case 是 `KF01-owner-after-seal`、`KF02-worker-native-ready`、`KF03-guardian-before-worker`、`KF04-owner-and-guardian`。执行入口不接受任意 PID、命令、信号或路径。离线 verify 只读取固定 evidence target/case/UUID，不启动产品、不访问 Keychain。

第一次同 SHA 正常运行，在两个 Mac 的 gate/recover 成功后调用 export，上传 `evidence/keychain-fixture/<target>/k2a-proof/` 为 `xray-m6-keychain-k2a-<target>-<attempt>`。导出只有以下 18 个原件及 `proof.json`，共 19 文件：

```text
fixture.json environment.json recovery.json config.json config.plist
sealed-ready.json sealed.json original.json cleanup.json guardian.json
keychain-create-intent.plist created-keychain.plist
keychain-01-create-item-intent.plist keychain-01-create-item-complete.plist
keychain-02-set-settings-intent.plist keychain-02-set-settings-complete.plist
keychain-03-partition-intent.plist keychain-03-partition-complete.plist
```

第二次同完整 SHA 的 fault dispatch，将正整数输入放入 `M6_KEYCHAIN_PREREQUISITE_RUN_ID`。先 intake，再对当前 job 实际新 A/B/D 包运行正常 gate/recover/export，最后运行选定 fault。跨架构证明约束实现与平台契约；当前机器只复用自己 job 的实际包路径和签名字节。四个 case 可同 SHA 顺序 dispatch。证明无需提交 Git，因此没有候选 SHA 循环。

## intake 的信任边界

仅 intake 步骤提供 GH_TOKEN。所有 HTTP 为 GET；Authorization 只发送给 api.github.com，受限 GitHub artifact 存储跳转不转发凭据，不记录签名 URL。ZIP/XML 使用锁定 Node 依赖在进程内解析；intake/export/collect/离线 verify 不为解析元数据启动 Python。

核验同仓库 `ice-juice/MultiZen_i18n`、固定 `.github/workflows/xray-product.yml`、push/workflow_dispatch、非 fork、完整候选 SHA、已完成 run、固定 attempt、两个精确 artifact 名、未过期、Actions SHA256。下载中 attempt 变化则拒绝。ZIP 只允许上述 19 个固定普通文件，拒绝路径穿越、重复、symlink、加密或额外 Keychain/包文件。配置 JSON/plist、创建 marker、原件 SHA、两架构正常 K2a/独立恢复和契约源码必须一致。旧三文件 fixture artifact 不足以准入。

固定六份 transition 原件以原始字节 SHA 连成 01 create-item→02 set-settings→03 partition；初始 created-keychain 保持原字节。纯 validator 由 export/intake/原件 reducer 共用，验证意图/完成配对、前驱 identity、同 device/uid/path、0600/单链接、相同 inode 或旧 FD 已 unlink 的记录、item 持久引用/ACL 连续性和精确三份 partitions。sealed audit、checkpoint journal 和 cleanup 必须绑定最新完成身份。缺 completion、乱序、未知 inode 或重算摘要后的语义篡改仍拒绝；本次适配不新增 fault 窗口，也不把 API→completion 空窗改成恢复通过。

API 元数据、原 ZIP 及摘要和原件均保留。run 在任何新租约/Keychain 前重新解码核对 archive、当前 job K2a 和实际包。执行进程拒绝继承 GH_TOKEN、GITHUB_TOKEN、XRAY_ENGINE_GITHUB_TOKEN。

## 生产执行与预算

每 case 独立 UUID/nonce/private Keychain/userData，label 沿用既有 `m6-keychain-<UUID>` 格式；case 隔离留在 config.fault，未放宽 PTY 参数。新目录以独占 mkdir 创建并回读规范路径、uid 和 0700；文件独占/no-follow 打开，回读身份、链接数、权限和原字节，JSON/plist 一致后才启动 owner。首次执行及每次复用 Python 前检查 launcher/runtime 的当前路径和字节。账户在启动前写一次 case 预留，即使预算耗尽也不允许同 job 再开另一个 case。

复制并验签当前 job 已验证 helper，保留当前 A/B/D 包。包复查使用当前 K2a 绑定的 A/D 准备收据、完整文件/link/执行位 inventory 和固定只读 codesign；不重建 runtime verifier，不执行包中代码。完整 inventory/签名在启动前和恢复后核验；30 秒暂停点再次检查应用入口字节/签名和冻结源码。

owner/guardian/worker 固定命令；两个检查点默认关闭。controller 不在受害者组内，从 journal/检查点推导 victim，先核对映像 SHA，再记录实际内核观察的开始/完成时刻；不能用后续 hash 完成时间让旧观察变新。固定信号适配器在发送前再取一次内核身份，并检查暂停期限、总期限和观察新鲜度。仅发送 SIGKILL 并确认退出。KF04 固定 guardian→owner；KF02 真实 A/safeStorage/后代已启动并登记后暂停，不能用 Python 登记代替原生 readiness。未知 actor 不发信号，恢复也不能按名称/组清理未知对象。

run 共 900 秒；checkpoint 30 秒；退出观察 10 秒；owner/guardian 等待最多 120 秒；独立恢复最多 300 秒，受总剩余预算约束。一个绝对 deadline 贯穿准入、准备、信号和复核；超时中止正在运行的受限命令，并拒绝后续命令/信号启动。只读文件遍历即使正在退出也不能继续进入新的系统动作。步骤建议 intake 5 分钟、export 2 分钟、run 17 分钟、recover 6 分钟、collect 3 分钟。未证明 Python/Node monotonic 共同原点时拒绝信号；真实预算需两架构验证。

## 中断、恢复和独立复算

run 失败后可执行 recover/collect。已有 UNKNOWN/FAIL recovery 不删除、不重试；已有 PASS 只重新核对 actor/组、私有文件缺失、原 snapshot、源码和包。恢复前保存 fixture 原字节；原 fixture 缺失则拒绝，不能补成功原件。

collect 每次重新按固定名单采集，写独立 collection/reduction，不重写原 case-report 或 fixture。它使用单独 metadataCollector，只允许固定原件读和 evidence 写，不进入 native adapter，也没有 Git、子进程、包检查、进程观察、信号或恢复能力。如果首次采集记录 NOT_GENERATED，后续恢复合法产生原件，则新 collection 收入这些原件，原 run UNKNOWN 保留。已保存 originals 字节变化则拒绝覆盖。工作流仍要求原 run/recover/collect 三步成功，不能用后续清理结果抹去运行失败。

reducer 不信任 case-report.status：从 Actions/原 ZIP/原件摘要、同 SHA/run/attempt/架构、当前 job A/B/D、配置/创建身份、封存策略、checkpoint journal、两次动作前身份、SIGKILL 后退出、恢复前 fixture、cleanup、owner/guardian/actor/组独立观察重算。缺原件、摘要/来源漂移、未知恢复和原 fixture 改写均拒绝。结果只授予该 case 的 `PASS_RECOVERY_VERIFIED`，业务/发布资格固定 false。

上传只含 `evidence/keychain-fault/<target>/<case>/<UUID>/*.json`，以及该 UUID 下 `originals/*.json`、`originals/*.plist`、`originals/intake-darwin-*.zip`。ZIP 仅为已验证 K2a 元数据，不是测试包。JSON/XML 单文件 2 MiB、创建 marker 16 KiB、ZIP 24 MiB、总采集 80 MiB。禁止递归上传 `.runtime`、私有 Keychain、业务数据库、包、密码/密钥/原始 PTY。

## 验证范围

本地测试覆盖四个 controller/完整状态机、两架构 intake 与坏来源/摘要、GET 凭据隔离、固定生产命令/信号、metadata ZIP/plist、独立原件 reducer、晚到恢复采集及正常 fixture/业务资格回归。没有原生 Mac fault/business 执行，也没有编造有效双平台凭据。

API-success→durable creation identity 空窗、十个 write-intent/API windows、partition/PTY/delete 扩展和未知启动的原生矩阵仍未覆盖，`writeIntentApiWindowsCovered=false`。KF02 后代稳定性、暂停 reaping、实际账户/权限和预算都待实机。原创建修复和原始 FAIL/UNKNOWN 不变；本任务没有修改 C/创建权限实现，也不修改工作流。
