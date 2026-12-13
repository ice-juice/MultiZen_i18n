# M6 发行收口：先验收候选，最后发布同一批字节

本目录提供原生报告 adapter、只复制受测发行字节的 producer、五目标收集器和只读聚合器。现有原生工作流继续承担产品测试；本目录不构建、不运行产品、不安装、不联网，也不创建 Release/tag 或修改 Git。候选 `d2c7490555a1dac2edc1a35ac720f1e2b745b2f2182ce189ea14dd8f41ef023a` 已取得五份完整原生收据（双 Mac 使用 K3 business），组装与独立聚合均为 `PASS_CURRENT_SCOPE_EVIDENCE`，`fiveTargetCandidateReady=true`。实际 7 个受测发行文件、authenticated run/job API、23,343 文件 canonical 清单与锁文件均已保留并独立核验，见[最终审计](../recheck/evidence/d2c74905-five-target-acceptance.json)和[五平台独立报告](../recheck/evidence/d2c74905-five-target-independent-review.json)。早期 `0bf5a47` 的[原件审查](../review-47252182374.md)保留历史边界。工作流接线和独立 publisher 已实现，真实发布尚未执行。

当前同源码开发候选的五目标运行与原包/API 留存已完成；各目标来自各自真实原生 run，尚未执行单次正式 release workflow，完整发行资格仍独立待验。macOS 13 按用户 2026-12-03 的明确安排保留目标、延后真实机器验证；它不阻止其它开发和原生 CI，也不能被标记为已通过或自动改成 macOS 15。具体决策见 [开发方案](../../../../docs/xray-cross-platform-development-plan.md)。正式签名公证、系统 Keychain 迁移、全平台安装器版本/自动更新与发布授权不由本次聚合授予。

## 原始 release.yml 的审查记录

只读审查摘要及原始输入 SHA 见 [source-audit.json](source-audit.json)。原流程先创建公开 Release，正文是 `Build in progress…`，随后各平台 builder 直接上传。任一构建失败都可能留下公开的部分版本；release-notes 还会在未取消但构建失败时更新正文。预创建曾解决并行 POST 的 422 冲突，但没有解决验收和公开的顺序。以下问题属于该历史输入，开发分支的新接线已改为验收后再执行授权发布。

原发布矩阵只有四个目标，缺 Linux ARM64；Node 使用浮动 24，Ubuntu 使用浮动 latest，与原生验收的 Node 22.23.5、Ubuntu 22.04 x64 / 24.04 ARM64 不一致。构建使用发布脚本且依赖安装允许运行 native scripts，也没有复用隔离构建/原生 ABI 保护和产品门禁。Release 名称从 package.version 生成，却不核对它与触发 tag 相同；不相同时 `--target` 还可能为另一个版本创建 tag。`gh release view` 任意错误均被当成不存在，不能区分 404 与权限/网络失败。

## 最小工作流重构顺序

1. 为现有 `.github/workflows/xray-product.yml` 和 `xray-linux-product.yml` 增加 `workflow_call` 接口，保留当前开发分支 push/manual 验证入口。前者继续负责 Windows 和两个 Mac，后者继续负责两个 Linux。release.yml 只调度这两个原生工作流，不复制 matrix 测试脚本，不新建通用测试框架。所有构建保持统一 `package --publish never`，B 只构建一次。
2. 当前真实 A 的准备脚本及往返脚本接入每个平台 B 所在 native job，复用同一用户、宿主加密服务和受控 userData。Windows 执行 A→B→A；POSIX 执行 A→B→A→B，并验证旧平台 unsupported 时保留选择、普通代理可用、Xray 不回落 direct。独立真实 D 发行策略变体执行 B→D→B。现有 `xray-compatibility.yml` 只准备 A，不能作为兼容性 PASS；继续复用其脚本，不下载另一个 run 的 B 来拼接通过。
3. 在各 native job 内，只有既有详细门禁完成后才写本目录定义的 `XRAY_NATIVE_RELEASE_RECEIPT`。保留 **实际接受测试的**七个发行文件及显式原始证据白名单：Windows NSIS；两个 Mac 各 DMG+ZIP；两个 Linux 各 AppImage。Windows 若需更换发布文件名，只复制/重命名已验证的相同字节，不重新打包；Linux 继续同一次正常 package 产出 unpacked 和 AppImage。
4. 用同一调用 workflow 收集五个目标。制品 intake 复用既有“按确切 run/attempt、GitHub artifact ID/API digest、下载字节摘要、源提交”核验方式；保留原始 run API 响应与安全解包结果。汇总器消费实际 JSON 和本地发行文件，缺一个目标、缺原始报告、字节变化、错 run/commit/工具链/安装路径都返回 blocker。GitHub conclusion 不参与产品 PASS 判定。
5. 发行版本与触发 tag 必须先相等；已有 tag 解析出的完整 commit/object format 必须等于候选。候选验证阶段只需仓库读取和同次 Actions 制品读取；仅最终单个 publisher job 声明 `contents: write`，使用现有 `GITHUB_TOKEN`。不假设新证书、额外 secret 或未配置的 Environment。
6. 后续得到既定发行授权并完成该版本必选门槛后，publisher 才创建**一个 draft**，使用已有 tag 与 `--verify-tag`，不使用会隐式创建 tag 的 `--target`。上传已验字节，重新比对服务器资产名称/数量/大小/摘要，最后才公开。禁止 builder 再构建一遍，禁止并行创建 Release，禁止 `--clobber` 覆盖同名不同字节。重跑仅可跳过已经完全相同的 draft 资产；既有公开版本、不同摘要或查询失败应停止并保留现场。
7. notes 在公开前生成到文件，以 `--notes-file` 提交，包含确切候选、五目标结果、SHA256SUMS、实际签名边界和 macOS 13 待验说明。失败任务仅保留 CI 证据，不修改公开版本。`latest*.yml`、blockmap 等 updater 资产统一收集并检查版本、包名、大小/SHA512 与本次已验文件；Mac 双架构共同生成更新描述。元数据派生/检查及 publisher 已有本地实现与 mock 验证，当前边界见[发布方案](../publish/README.md)。

release 调度已接入显式 K3 前置选择：已有稳定 tag 上的手动 dispatch 必须提供同 SHA 的正常 K2a 和 KF01–KF04 五个不同正整数 run ID；单次 desktop 调用在两个 Mac 上运行 business，在 Windows 上运行普通 gate 并清空 Keychain 前置参数，Linux 保持原调用。tag push 只验证 tag、版本和源码，不启动 native job 或生成候选。前置原件的同源码/attempt/两架构验证、五份收据的同一当前 run/attempt 与唯一 reusable workflow 绑定均保持原合同。应先冻结包含此接线的候选，再完成[K3 同源验证](../compatibility/posix/keychain-business-workflow.md)和同次五目标原包汇总；本地接线验证不能替代真实发行验收，也不授予 tag、草稿或正式发布授权。

上述步骤不新增自动发布授权。汇总通过、最低系统验收、用户/既定发布流程的授权是三件事，不能互相替代。

## 五目标总表合同

| 目标 | 复用原生入口 | 必留发行文件 | 安装入口 | runtime 必须覆盖 | 数据与平台关闭 |
| --- | --- | --- | --- | --- | --- |
| win32-x64 | xray-product | NSIS | 真实安装的同 SHA 包 | 普通 22 项、共享 9 项及 startup/ABI/清理 | 同 job A-B-A；真实 B-D-B |
| darwin-arm64 | xray-product | DMG、ZIP | 两种安装副本及签名封装 | DMG 普通矩阵、ZIP 共享矩阵；同 payload | 同 job A-B-A-B；真实 B-D-B |
| darwin-x64 | xray-product | DMG、ZIP | 两种安装副本及签名封装 | DMG 普通矩阵、ZIP 共享矩阵；同 payload | 同 job A-B-A-B；真实 B-D-B |
| linux-x64 | xray-linux-product | AppImage | 实际 FUSE/AppRun smoke | **挂载包**普通和共享双浏览器矩阵 | 同 job A-B-A-B；真实 B-D-B |
| linux-arm64 | xray-linux-product | AppImage | 实际 FUSE/AppRun/scoped policy smoke | **挂载包**普通和共享双浏览器矩阵 | 同 job A-B-A-B；真实 B-D-B |

`contract.json` 固定上述目标、工具链、六个 payload 摘要和必须证据种类。adapter 直接接受已有原文：Linux 完整 runtime 为 `PASS_MOUNTED_APPIMAGE_PRODUCT_MATRICES`，其外层安装结果为 `PASS_APPIMAGE_MOUNTED_DUAL_BROWSER`；smoke 仍只满足安装入口。Windows 数据往返为 `PASS_APPLICATION_PACKAGE_ROUNDTRIP`，POSIX 为 `PASS_POSIX_APPLICATION_PACKAGE_ROUNDTRIP`，真实 D 往返为 `PASS_DECLARED_DISABLED_POLICY_ROUNDTRIP`。不创建同义标准化 raw 报告；基线或 D 准备通过仍不能满足往返验收。

所有目标的 B 共享完整 `sourceCommit`、Git object format、候选版本、canonical Git-blob source manifest SHA 和 lockfile SHA。Windows checkout 可能有 CRLF；实际工作树 `sourceSha256` 由各 native job 冻结，不能粗暴要求它与另一个平台的原始文本字节相同。canonical manifest 必须由确切 Git 对象生成，并由现有源代码绑定检查证明实际 checkout 的表示形式。A/D 的不同真实源码另列 provenance，不能用它们覆盖 B 的 source identity。

六个 payload 摘要为主程序、app.asar、runtime manifest、core、host、packaged SQLite。每个发行文件须有实际保留文件、字节数、SHA256 和关联 payload；安装报告中的发行文件 SHA 必须相同。归档/压缩文件 SHA 与 Actions 外层 artifact archive digest 是两个不同字段，不能互换。

工具链固定为 Node 22.23.5、Yarn 4.5.0、Electron 33.4.11 / ABI 130、electron-builder 25.1.8、应用 SQLite 11.10.0。系统编译器/真实 OS 由 native environment 记录，不虚构跨平台相同编译器。当前 Mac 分发为 ad-hoc，Windows/Linux 为 unsigned；这不等于 Developer ID、公证或 Authenticode 信任。后续若变更信任模式，须独立调整并验证合同，不能在 receipt 中自填 trusted。

## 本地 bundle 格式与消费

根 manifest 的 `kind` 为 `XRAY_RELEASE_CANDIDATE`，字段如下；每个引用均为 `{path, sha256}`，path 是 bundle 内的普通相对文件，拒绝 traversal、symlink/junction、重复 JSON key。

| 字段 | 内容 |
| --- | --- |
| candidate | sourceCommit、gitObjectFormat、version、toolchain、canonicalSourceManifestSha256、lockfileSha256 |
| sourceManifest | 实际 canonical JSON；内含相同 sourceCommit 与 Git 源文件 SHA 表 |
| lockfile | 实际 canonical yarn.lock 字节引用 |
| targets | 恰好五个 platformKey，每项引用 native job 产生的 target receipt |

每份 target receipt 的 `kind` 为 `XRAY_NATIVE_RELEASE_RECEIPT`，包括相同 candidate、六摘要 subject、run（id/attempt/job/被调用 workflow）、native（system/machine/osVersion/emulated=false）、runEvidence（已认证收集的原始 GitHub run API JSON）、environmentEvidence、candidateEvidence、artifacts、distributionTrust、requirements。run API 的 id/attempt/head_sha/repository 必须对应 native environment；其中 conclusion 即使是 success 也不代替任何 requirement。

`requirements` 必须正好包含 `product`、`installation`、`runtime`、`data-roundtrip`、`platform-disabled`。每项绑定 B 的 subject、实际 artifactSha256、同一个 native run/job、cleanupConfirmed，以及原始 rawReport 引用。runtime 还必须提供真实 startupReport 和 ordinary/shared 两份 matrix 引用；汇总器重新检查实际 Electron/ABI、22/9 个已完成条目、两个实际 engine、同 payload、实际安装路径、隔离状态、无 page/cleanup 错误和已保存角色的终止/端口回收观察。

data-roundtrip 重新检查原始 inputs 中 B 的六摘要、版本和源码，A 与 B 的 app.asar/main hash 和历史确实不同，以及原始报告没有恢复数据或直接改 DB。platform-disabled 要求原始报告明确真实构建策略变体，拒绝环境变量开关替代。详细逐请求认证、失败关闭、策略执行等 oracle 继续由现有 native/M6 测试器负责；producer 必须在这些 oracle 成功后生成 receipt，不能根据 workflow conclusion 或调用方传入的 PASS 临时拼一个证明。

调用汇总器：

```sh
python3 -B scripts/xray-cross-platform/m6/release/aggregate.py \
  --root <已验证并安全展开的候选bundle目录> \
  --manifest candidate.json \
  --output <新的验收总表.json>
```

汇总器只读证据和实际包字节，除了显式指定的新 output 不写文件；不联网、解包、启动产品、执行安装器或修改 Git/Release。JSON 每份最多 2 MiB，发行文件流式计算 SHA。报告始终列五目标与具体 blocker；exit 0 仅表示 `fiveTargetCandidateReady=true` 的当前范围证据齐全，exit 2 表示缺失或不一致。它永不把 `minimumOsValidationComplete` 或 `publicationAuthorized` 改成 true。

这是一层证据聚合，不是自签证明系统：认证下载必须发生在受信任 Actions/收集流程。伪造 JSON 与伪造包不能建立真实执行或发布授权。producer 和聚合器都拒绝把缺失证据包装成通过；包含不完整 receipt 的集合不能成为 ready candidate。

## Producer 固定接口

在该平台原生测试结束后调用，`--output` 是不存在的新目录：

```sh
python3 -B scripts/xray-cross-platform/m6/release/produce.py \
  --source-repository <当前Git仓库> \
  --reports <该平台M4或M5原始报告目录> \
  --target <platformKey> \
  --run-record <原始run API JSON> \
  --job-record <当前job API对象JSON> \
  --artifact <nsis或dmg或zip或appimage>=<实际受测文件> \
  --roundtrip <原始往返报告目录> \
  --disabled <原始D往返报告目录> \
  --output <新的平台bundle目录>
```

`--artifact` 按该平台角色重复传入；Mac 必须提供 DMG 与 ZIP。源文件先与原 installation 的真实 SHA 对比，再流式复制、复核源文件 identity 和目标 SHA。只变更目标文件名为 `MultiZen-<version>-<platform>[-setup].<ext>`，没有重打包入口；缺文件和同名不同字节都留下明确 blocker。尚无往返/disabled/API 时可省略对应参数，producer 仍保留已核验的发行文件和报告，返回 exit 2；调用方应保存该退出码并继续上传诊断，不能把 exit 2 当作产品通过。

平台 bundle 根文件是 `receipt.json`，kind=`XRAY_NATIVE_RELEASE_RECEIPT`。其状态仅有 `PASS_NATIVE_RELEASE_RECEIPT` 或 `INCOMPLETE_NATIVE_RELEASE_RECEIPT`；后者逐项记录 blockers。实际发行文件位于 `assets/`，原 JSON 字节位于 `raw/product/`、`raw/data-roundtrip/`、`raw/platform-disabled/`，API 原文位于 `provenance/`。`source-manifest.json` 由确切完整 Git commit 的全部 blobs 生成，包含 Git object IDs/modes 与 SHA256，canonical `yarn.lock` 不依赖当前工作树。`source-binding.json` 核实 native 冻结源码，Windows 仅允许可证明的 canonical/CRLF 表示；不同内容、Linux 上伪 CRLF、未提交文件均拒绝。producer 的全部实现文件（以 IMPLEMENTATION_FILES 为准）也必须属于候选源码；用新 adapter 回看旧提交可以保留诊断，不能为旧提交生成可发布 PASS。

Windows roundtrip 读取同目录 `roundtrip.json` 和 `gate.json`，核真实同 job gate、raw hash 与 fixture 回收。D 读取 `runtime.json`、`gate.json`、`preparation.json`，绑定单策略文件变体、B/D/B 原始阶段及同候选 B。不存在的场景保持未完成。

Mac 两项兼容性要求还必须提供 `--mac-keychain <business-proof目录>`。Producer 保留原 `proof.json` 所引用的配置、准入、fixture、独立 recovery、sealed/final 审计、18 份业务 hook 审计、两份业务 raw/environment/ciphertext 及 D command ledger/log；receipt 顶层 `macKeychain` 用 bundle 内相对路径关联它们。ABAB 从 `posix/evidence/keychain-roundtrip/<target>` 读取，不回退到原登录 Keychain 场景。

`mac_keychain.py` 独立校验所有原件摘要、同源码/run/架构、原 B candidate 字节、A/B/D 精确身份、私有项与授权列表、阶段审计顺序、密文及恢复回收；`mac_keychain_runtime.py` 独立重验业务请求、签名、原状态、加密选项和清理结果。单有 business-gate PASS、重算包装摘要、fixture FAIL 后 recovery PASS、或 K2 gate PASS 均不能获得业务资格。config 文件 SHA256 与 `configSha256ForHooks` 规范化正文摘要分别验证，规范化 JSON 使用固定键排序和 UTF-8。

该资格唯一名称为 `m6-macos-preprovisioned-private-keychain-v1`。它限定预置私有 Keychain，两个业务场景各自复用自己的 userData；首次系统建项、现有登录项迁移、Developer ID 免提示、安装器升级和最低 OS 资格仍为 false。恢复后的 business-gate 仅读取保留的原始审计，不再访问已删除的私有 Keychain。工作流依次执行 lease 恢复、独立 recovery、D 原门禁、只读 business-gate，再产生收据；`M6_MAC_KEYCHAIN_MODE=gate` 期间仍不执行业务。

包含 `keychain-business-admission.mjs` 的候选源码还必须提供 `--mac-keychain-closure <keychain-business-admission目录>`。Producer 在独立 `macKeychainClosure` 侧证中保留 admission、closure、10 份两架构 K2a/KF01–KF04 原始 ZIP、18 份当前创建与恢复原件，以及旧 `proof.json` 的原始字节。旧 `macKeychain` 的字段和两项业务 runtime 判定保持原契约。是否要求此侧证由候选的 canonical source manifest 决定，删除收据字段或本地文件不能降级要求。

`mac_keychain_closure.py` 先核对同源码、run、attempt、架构和全部原件摘要，再以固定本地 Node 入口离线重算前置准入、创建链与业务闭环。只执行当前审查工具中与 canonical 源码摘要匹配的模块及其相对依赖；不从 artifact 执行代码，不调用网络或 Keychain，也不启动业务程序。所用 Node 需在 `PATH` 可用，并安装候选锁定的元数据解析依赖。归档复制或汇总后仍逐份重验；PASS 字段和外层摘要不能替代原件。历史候选应使用其自身源码版本的 adapter 审查，新的侧证不追补到历史收据。

authenticated API 收集必须是独立只读步骤，令牌仅传给该收集进程，不传产品、浏览器或 producer。收集确切 run/attempt 的 run 对象，按本 job 的 runner/name 唯一选择 job，并保存该 job 的原始 API 对象；不得凭首个 jobs 条目猜测。`in_progress` 合法，conclusion 从不参与产品 PASS。直接入口核精确 workflow/job 名；`workflow_call` 则必须在原 run 的 `referenced_workflows` 中找到唯一、同候选 SHA 的 callee，job 名必须对应其真实后缀，caller 与 callee 文件都必须属于候选 Git 树。缺少 API 字段时失败并保留原文，不降级猜测。

## 收集五个 native bundle

```sh
python3 -B scripts/xray-cross-platform/m6/release/assemble.py \
  --target win32-x64=<Windows bundle> \
  --target darwin-arm64=<ARM Mac bundle> \
  --target darwin-x64=<Intel Mac bundle> \
  --target linux-x64=<x64 Linux bundle> \
  --target linux-arm64=<ARM Linux bundle> \
  --output <新的五目标集合目录>
```

收集器只按原 receipt 引用复制已校验文件，将 wrapper 的相对引用加上 `targets/<platform>/` 前缀；原 raw JSON、canonical lock 与七个发行文件均保留原字节，同时保留每份原 native receipt。集合根生成 `candidate.json` 和 `aggregate.json`。不同源码/版本/工具链、缺目标、改包、未完成 receipt 均失败；每份平台收据及其 payload 必须保持原 run/job 绑定。开发候选可收集同源码的独立原生 run，本轮 Windows 为 `49146804918`、双 Mac K3 为 `49161218515`、双 Linux 为 `49146900825`；正式 release 调度另要求同次调用与固定 reusable workflow，不能用开发集合替代该资格。exit 0 仅代表当前范围的完整五目标证据，最低 macOS 13 验证和发布授权始终独立。

## 当前阻断与验证边界

- `d2c74905` 五目标完整收据、实际发行文件与 authenticated API 已独立通过，Mac 双架构 K3 的 ABAB/BDB、恢复、业务 proof 与 closure 齐全；五平台聚合无 blocker。证据位于 `.cache/m6-native-d2c74905/`，提交审计见上文。
- 原生 `47149816497` 和 `47142913114` 等历史记录继续保留。当前候选首次正常 run `49146804918` 因 ARM hosted runner 容量失败；其已通过 Windows 收据单独验收，后续正常双 K2a 使用独立成功 run `49149800026`，不拼接不同 run 的双 Mac 前置。
- 本轮未合 main、创建 tag 或发布，未执行单次正式 release 调度。`publicationAuthorized` 与其它完整资格标记保持 false，文档收口提交不冒充已测候选。
- A、B 若版本字符串相同，数据往返不证明安装器版本比较、升级/降级 UI 或自动更新；这些发行说明必须单列，不能借本汇总结果宣称已验。
- macOS 13 是用户延期的独立待验项。当前系统上的五目标候选可继续推进，完整最低系统兼容性仍为 false。

本地 `test_aggregate.py` 使用合成 JSON 和小字节文件，验证缺目标、改包、错 run/source/工具链、仅 workflow 绿色、错误安装路径、缺真实浏览器矩阵、未知清理、把 smoke/基线准备当完整通过、伪基线、环境变量 disabled、路径逃逸和未经验证的签名声明都会拒绝。它不形成任何产品验收证据。

`test_produce.py` 另外验证 SHA1/SHA256 Git 原始对象、CRLF 证明、保留字节、错 job/callee、重复输出与五目标收集；给出 `--source-repository <验证对象仓库> --evidence-root <已下载evidence根目录>` 时，还会实际读取上述四套原生 artifacts，确认原报告不改写、缺发行字节/API/后续兼容性仍为 INCOMPLETE。其中七发行文件收集成功路径使用合成小文件，只证明复制与绑定逻辑，不能声称七个真实发行包已经留存。
