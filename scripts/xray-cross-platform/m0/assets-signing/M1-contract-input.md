# M1 资产与完整性契约输入

状态：M0 后续实施分工输入，尚未实现。依据当前 `prepare-xray.mjs`、Windows v1 manifest、M0 `asset-lock.json`、`verify_assets.py` 及签名证据整理。本文不修改生产文件、工作流或根方案；M0 门禁关闭后才据最终选定的入口/宿主协议执行 M1。

## 1. M1 的交付边界

M1 建立一份受版本控制的多平台输入锁、一份只描述最终包内字节的运行时清单，以及构建/运行共用的纯校验规则。不能把 M0 审计报告直接当成生产清单，也不能把未签名或尚无真实 POSIX 宿主的 staging 声称为可运行包。

原 `prepare-xray.mjs` 同时承担下载、校验、资源目录覆盖、C# 编译和 host 摘要。重构后避免写 `resources/xray/xray.exe` 这类共享源目录；所有调用明确目标，下载准备与最终签名后清单生成分开。M1 可以完成五平台 core 的准备与静态验收；POSIX 的完整 runtime 清单与启动证据仍依赖 M2 真实宿主，禁止用占位宿主凑过门禁。

## 2. 最小模块拆分与调用契约

| 拟议路径 | 职责 | 不承担 |
| --- | --- | --- |
| `src/shared/xray/asset-contract.mjs` + `.d.mts` | 无副作用的 JS 校验实现与 TS 声明：平台表、源/runtime schema、文件名约束、PE/Mach-O/ELF头校验 | 不读磁盘、不联网、不启动进程、不调用 Electron |
| `scripts/xray/assets.mjs` | 构建侧 I/O：固定资产下载/缓存、受限解压、写准备回执、组装 final runtime manifest、包内验收 | 不自行发布、不改源锁、不猜目标架构 |
| `scripts/prepare-xray.mjs` | 保留既有入口，解析显式 CLI 子命令、调用 assets；输出机器回执/错误码 | 不复制一套校验逻辑；不使用M0 Python作为安装运行依赖 |
| `src/main/xray/XrayAssetVerifier.ts` | 主进程侧只读文件/权限/realpath校验，调用同一纯契约，返回已验证路径和元数据 | 不下载修复、不在启动时重签、不重写清单 |

纯契约采用标准 ESM `.mjs`，避免构建 Node 22 依赖未经启用的 TS stripping；配 `.d.mts` 让 TS 调用者获得类型。若项目现有 bundler/tsconfig 不接受该目录结构，可移到专用共享 package，但必须保持单一实现，不为构建与运行维护两份逐渐分叉的字节解析器。

建议导出接口（名称可在落实时统一，语义固定）：

```ts
type PlatformKey = "win32-x64" | "darwin-arm64" | "darwin-x64" | "linux-x64" | "linux-arm64";
parseSourceManifest(value: unknown): SourceManifestV2;
selectAsset(manifest: SourceManifestV2, platform: string, arch: string): SelectedAsset;
parseRuntimeManifest(value: unknown, expectedTarget: PlatformKey): RuntimeManifestV2;
inspectExecutable(bytes: Uint8Array, target: PlatformKey): ExecutableFormat;
verifyXrayDirectory(directory: string, target: PlatformKey, options?: { allowLegacyWindows?: boolean }): Promise<VerifiedXrayAssets>;
```

`verifyXrayDirectory` 位于主进程适配层，其余位于纯模块。返回的 core/host 路径必须由目录和已校验的相对 basename 生成，不能直接信任 JSON 提供的绝对路径。错误使用稳定枚举与安全字段，不泄漏下载认证、环境或节点配置。

## 3. 源清单 schema v2

位置继续为 `apps/desktop/resources/xray/manifest.json`，包含以下精确字段：

| 字段 | 规则 |
| --- | --- |
| `schemaVersion` | 整数2；其他版本拒绝 |
| `version` | 固定 Xray 版本，本次26.11.9 |
| `source` | 已解析源码 commit URL；本次以676eaf66…完整40位上游commit为准，不只用可变tag |
| `sourceTag` | `v26.11.9`，用于人类定位；不代替commit |
| `license` | `MPL-2.0` |
| `assets` | 以 PlatformKey 为键的五平台条目，无未知平台隐式映射 |
| `assets[key].url` | HTTPS固定版本官方zip URL，不含query/fragment/凭据 |
| `assets[key].archiveSha256` | 小写64位hex，来自已评审锁 |
| `assets[key].upstreamExecutableSha256` | 原始未做应用签名的core摘要，小写64位hex |
| `assets[key].executable` | Windows严格`xray.exe`，POSIX严格`xray`，不接受路径分隔符 |

M0 asset-lock 的上述字段可原样迁入，不能保留 `status: M0_ASSET_LOCK_CANDIDATE`、`verificationMode`、运行时间或limitations作为运行契约。审计信息留在证据回执。输入对象使用精确允许字段；缺字段、额外关键结构或占位摘要均拒绝。构建只读取源锁，只有独立的资产升级流程才允许修改它。

源锁不包含最终 host 摘要，因为它来自本次源码/编译器；不包含 macOS 最终 core 摘要，因为签名会改变字节。也不把“minOS13头约束”变成全产品支持声明。

## 4. Runtime manifest v2

最终包内固定名称 `xray/manifest.runtime.json`。建议最小结构：

```text
schemaVersion: 2
platformKey: PlatformKey
version: Xray version
sourceCommit: 本应用构建候选完整提交（允许仓库实际SHA-1或SHA-256长度）
sourceManifestSha256: 本次读取源清单原始字节摘要
core:
  file: xray.exe | xray
  sha256: 最终包内core字节摘要
  upstreamSha256: 对应源锁原始core摘要
host:
  file: XrayHost.exe | xray-host
  sha256: 最终包内host字节摘要
  protocolVersion: 宿主实际协议整数版本
entryProtocol: socks5 | http
signing:
  mode: none | ad-hoc | developer-id
```

所有字段必填，除两个对象内明确字段外拒绝未知结构。文件只能是目标平台的固定basename；sha均小写64位；提交不能写`latest`或省略。若开发态源树允许dirty，准备回执单独记录相关源码摘要，runtime仍记录真实基线提交，不能伪称干净发行候选。未提交源码不具备发行证据时最终包验收拒绝发布标记，而不是伪造commit。

`host.protocolVersion` 和 `entryProtocol` 必须由宿主构建/集成契约给出，不由随包 JSON 任意决定可用功能。建议Windows原协议为1且socks5，新增POSIX原生协议为2且http；**具体编号和HTTP路线需在M0修订后冻结**。运行 verifier 与process adapter持有同一允许组合，未知组合拒绝。完整功能开关、平台是否已发布支持应由应用平台表控制，不允许替换manifest便扩大支持范围。

`signing.mode` 是构建方式描述，不能替代 `codesign --verify` 或签名身份验证。Windows/Linux允许none；macOS至少采用已验证的ad-hoc流程，正式Developer ID单列。运行摘要保护字节一致性，无法独立对抗能同时修改应用与清单的人；依旧依赖可信发行及包签名。

运行时已校验结果建议包含 `platformKey/version/corePath/hostPath/hostProtocolVersion/entryProtocol`，供运行适配器使用。旧清单适配结果明确标注 `manifestVersion: 1`，不可混入v2原始结构。

## 5. 构建入口与 staging 路径

以下均为相对 `<项目根目录>` 路径；staging和缓存不进入Git：

| 类别 | 路径及语义 |
| --- | --- |
| 只读输入 | `apps/desktop/resources/xray/manifest.json`、LICENSE、NOTICE及宿主源码 |
| 内容缓存 | `.cache/xray/<version>/<platformKey>/<archiveSha256>/<archiveName>`；命中仍核验摘要 |
| 独立运行staging | `apps/desktop/release/xray-staging/<runId>/<platformKey>/`；每次准备新目录，拒绝覆盖现有目录 |
| staging内输入快照 | `upstream/xray[.exe]`、构建回执；保留原始core供复核，不进入发行文件名单 |
| staging内包资源 | `package/xray/`：仅最终core、host、runtime manifest、LICENSE、NOTICE |
| 开发定位回执 | `apps/desktop/release/xray-dev/<platformKey>.json`：只指向该工作区允许staging根内的完成目录，原子替换；运行中实例继续持有原目录 |
| 安装后定位 | `join(process.resourcesPath,"xray")`，不使用开发指针或用户环境路径覆盖 |

开发定位回执不接受任意绝对路径或`..`；主进程仅在 `!app.isPackaged` 时读取并realpath验证。不使用一个会被重建覆盖的固定`resources/xray`目录作为活跃程序的运行资产。每个stage只包含一个目标，Windows arm64-compat仍为win32-x64 payload，不生成伪原生ARM64条目。

CLI建议三个子命令，复用同一内部实现：

```text
prepare-xray.mjs prepare --target <platformKey> --stage <fresh-stage> [--cache <owned-cache>] [--offline]
prepare-xray.mjs finalize --stage <prepared-stage> --host <built-host> --host-protocol <version> --entry-protocol <protocol> --signing-mode <mode>
prepare-xray.mjs verify --directory <final-xray-resource-dir> --target <platformKey>
```

`prepare` 完成固定zip/core摘要、格式、受限解压与输入快照，只产生准备回执；没有真实host不能生成有效runtime。`finalize` 在core/host最终字节稳定后构建runtime并执行完整验收；Windows宿主仍由原C#编译机制提供，POSIX构建由M2提供。`verify`只读，退出非0及结构化失败。运行库函数可接受具体平台字符串，但打包CLI目标必填，不从构建机process.arch推断产物。

构建回执最小字段：schemaVersion、状态、target、sourceManifestSha256、coreVersion、archive/core摘要、宿主构建信息（若已有）、平台/架构、工具链版本、阶段、错误码；FAIL先使该stage完成标记失效，禁止残留旧PASS被使用。网络失败记录无query URL、statusCode和阶段，不回落其他版本/平台、不改锁。离线模式缺缓存明确失败。

所有现有 `build:*`、`package:win:*` 与独立 `package-stage.mjs` 最终接入同一契约；M1先提供接口，后续阶段统一调用点。生成的builder配置将 `extraResources.from` 指向本次 `package/xray`，明确白名单，不使用源目录的`*.exe/*.json`通配复制。源仓库中 `.gitignore` 只忽略生成文件，宿主源码不能用 `XrayHost*` 一并忽略。

## 6. macOS 最终签名接点

Builder 25.1.8 的 `mac.sign` 是本次选定的单一签名拥有者：在应用拷贝阶段把本次core/host放入 `Contents/Resources/xray`，按完整Electron嵌套顺序完成内层最终签名，再调用 **库级** `finalizeRuntimeManifest(resourceDirectory, receipt, hostContract, signingMode)` 写最终摘要清单，然后签封外层app。`afterSign`只读调用verify，不写清单。

不能先在staging finalize后让builder再次改变内层字节，也不能外层签完才调用通用CLI改runtime。因此mac打包路径可先生成“prepared但未finalized”stage，最后在custom signer中对实际包资源完成finalize。开发态如需ad-hoc签名，同样先签内层再finalize，只是不宣称有外层app公证。

M0验证了最小app签名顺序，不代表M1可以跳过真实Electron helper/framework/entitlement处理。此接点必须在M4候选包重新验证，不能把静态asset verify作为`codesign`通过证明。

## 7. Windows v1 兼容读取

只有同时满足以下条件才读取旧组合：目标为win32-x64，且 `manifest.runtime.json` 文件**不存在**。随后要求旧 `manifest.json` 为原Windows字段、version/hash有效，`host-integrity.json.sha256`有效，两个固定exe格式/摘要都通过。

v2文件存在但JSON损坏、schema未知、摘要不符、路径非法或目标不符时立即失败，不能回退v1。任何POSIX不得走旧Windows清单；Windows ARM64模拟运行只按实际x64进程及payload核验，原生arm64拒绝。新构建永远生成v2；旧reader仅为一个发行周期兼容，不要求新包同时携带两套可能冲突的清单。

## 8. 可复用验证与必须新增的测试

M0的Python是独立审计参考，不与生产Node共享实现，这有利于交叉校验但不应成为用户机器运行依赖。已实际运行的17项格式检查可复用：5个平台真实样本接受、5个截断头拒绝、5个错误magic拒绝、Linux/macOS两类x64错报arm64拒绝。10项锁模式检查已覆盖5个平台精确双hash、错误archive/core hash、可选digest不可替换锁、HTTP失败脱敏、invalid lock清除旧PASS。

M1 Node测试必须针对生产入口直接运行，不能只重跑Python后声称Node实现已验证。新增有意义的负例：

- schema字段缺失/未知、非法64hex、平台与文件名不匹配、未知host协议或端点组合。
- PE偏移越界/signature/machine、Mach-O load command越界/错端序/fat拒绝、ELF class/endian/program-header bounds和machine/type。
- ZIP越界路径、绝对路径、重复目标成员、符号链接、超大解压成员；只取精确core成员，不复制geoip/geosite或意外可执行文件。
- cache摘要错误且不改锁、不覆盖已验证缓存；下载中断临时文件不可晋升；两个目标并发准备不串目录；offline缺缓存失败。
- runtime路径realpath逃逸/符号链接、缺host、权限失败、mac签名后的摘要与上游摘要分离。
- v2不存在的Windows旧读成功；v2存在损坏时绝不降级；POSIX旧格式拒绝。
- 打包明确名单只含目标core/host/清单/许可证，不夹带M0报告、源码、其他平台资产和临时回执。

真实二进制fixture使用已核验缓存或CI资产，不把数十MB写进测试仓库；头部负例可以在内存中截取/定点损坏已核验样本。格式测试不执行错平台二进制，不据解析成功声称支持最低OS。

## 9. Node22与依赖约束

构建入口固定Node22.23.5/Yarn4.5.0，使用标准`fs/promises`、`crypto`、`path`、`URL/fileURLToPath`、`fetch`、AbortSignal和`child_process.spawn({shell:false})`。不增加axios、解压CLI、Python或ts-node等运行依赖。现有`extract-zip`是desktop直接依赖，可复用但必须显式检查zip条目和边界；若它不能暴露验证所需信息，应添加直接声明的可审计zip读取依赖或独立封装，不能偷用未声明的传递依赖。

`.yarnrc.yml` 的nmHoistingLimits=workspaces意味着脚本从desktop workspace解析依赖，不假设根node_modules有extract-zip/builder。运行时纯校验代码必须只使用 Electron33.4.11内嵌Node20.18.3可用的能力，构建Node22可用并不代表运行代码可用。此轮不升级Electron/builder；后续冻结时把当前builder配置33.2.0与已验证33.4.11差异集中解决，不让新入口再产生一套隐式默认值。

M1完成口径：源锁/schema/纯校验与I/O入口测试完成、五平台core准备精确一致、Windows旧兼容及真实旧宿主启动回归可验证。POSIX完整宿主、HTTP UDS产品行为、签完整Electron包和所有平台发行仍属于M2及后续，不提前计入M1资产通过。
