# M6 发行收口：先验收候选，最后发布同一批字节

本目录交付可实施的最小重构方案、五目标证据合同和本地只读汇总器。**没有修改 release.yml，没有创建 Release/tag、合并 main 或推送。** 现有原生工作流仍是唯一产品测试器；标准化候选 receipt 的生产端、制品保留和最终发布 job 尚未接入。测试使用合成证据和小字节文件，不代表真实候选已经通过。

当前完整发行仍被 M5 mounted 双浏览器与 M6 兼容性等未完成项阻断。macOS 13 按用户 2026-12-03 的明确安排保留目标、延后真实机器验证；它不阻止其它开发和原生 CI，也不能被标记为已通过或自动改成 macOS 15。具体决策见 [开发方案](../../../../docs/xray-cross-platform-development-plan.md)。

## 现有 release.yml 的问题

只读审查摘要及输入 SHA 见 [source-audit.json](source-audit.json)。当前流程先创建公开 Release，正文是 `Build in progress…`，随后各平台 builder 直接上传。任一构建失败都可能留下公开的部分版本；release-notes 还会在未取消但构建失败时更新正文。预创建曾解决并行 POST 的 422 冲突，但没有解决验收和公开的顺序。

发布矩阵只有四个目标，缺 Linux ARM64；Node 使用浮动 24，Ubuntu 使用浮动 latest，与原生验收的 Node 22.23.5、Ubuntu 22.04 x64 / 24.04 ARM64 不一致。构建使用发布脚本且依赖安装允许运行 native scripts，也没有复用当前隔离构建/原生 ABI 保护和产品门禁。Release 名称从 package.version 生成，却不核对它与触发 tag 相同；不相同时 `--target` 还可能为另一个版本创建 tag。`gh release view` 任意错误均被当成不存在，不能区分 404 与权限/网络失败。

## 最小工作流重构顺序

1. 为现有 `.github/workflows/xray-product.yml` 和 `xray-linux-product.yml` 增加 `workflow_call` 接口，保留当前开发分支 push/manual 验证入口。前者继续负责 Windows 和两个 Mac，后者继续负责两个 Linux。release.yml 只调度这两个原生工作流，不复制 matrix 测试脚本，不新建通用测试框架。所有构建保持统一 `package --publish never`，B 只构建一次。
2. 当前真实 A 的准备脚本及往返脚本接入每个平台 B 所在 native job，复用同一用户、宿主加密服务和受控 userData。Windows 执行 A→B→A；POSIX 执行 A→B→A→B，并验证旧平台 unsupported 时保留选择、普通代理可用、Xray 不回落 direct。独立真实 D 发行策略变体执行 B→D→B。现有 `xray-compatibility.yml` 只准备 A，不能作为兼容性 PASS；继续复用其脚本，不下载另一个 run 的 B 来拼接通过。
3. 在各 native job 内，只有既有详细门禁完成后才写本目录定义的 `XRAY_NATIVE_RELEASE_RECEIPT`。保留 **实际接受测试的**七个发行文件及显式原始证据白名单：Windows NSIS；两个 Mac 各 DMG+ZIP；两个 Linux 各 AppImage。Windows 若需更换发布文件名，只复制/重命名已验证的相同字节，不重新打包；Linux 继续同一次正常 package 产出 unpacked 和 AppImage。
4. 用同一调用 workflow 收集五个目标。制品 intake 复用既有“按确切 run/attempt、GitHub artifact ID/API digest、下载字节摘要、源提交”核验方式；保留原始 run API 响应与安全解包结果。汇总器消费实际 JSON 和本地发行文件，缺一个目标、缺原始报告、字节变化、错 run/commit/工具链/安装路径都返回 blocker。GitHub conclusion 不参与产品 PASS 判定。
5. 发行版本与触发 tag 必须先相等；已有 tag 解析出的完整 commit/object format 必须等于候选。候选验证阶段只需仓库读取和同次 Actions 制品读取；仅最终单个 publisher job 声明 `contents: write`，使用现有 `GITHUB_TOKEN`。不假设新证书、额外 secret 或未配置的 Environment。
6. 后续得到既定发行授权并完成该版本必选门槛后，publisher 才创建**一个 draft**，使用已有 tag 与 `--verify-tag`，不使用会隐式创建 tag 的 `--target`。上传已验字节，重新比对服务器资产名称/数量/大小/摘要，最后才公开。禁止 builder 再构建一遍，禁止并行创建 Release，禁止 `--clobber` 覆盖同名不同字节。重跑仅可跳过已经完全相同的 draft 资产；既有公开版本、不同摘要或查询失败应停止并保留现场。
7. notes 在公开前生成到文件，以 `--notes-file` 提交，包含确切候选、五目标结果、SHA256SUMS、实际签名边界和 macOS 13 待验说明。失败任务仅保留 CI 证据，不修改公开版本。`latest*.yml`、blockmap 等 updater 资产需统一收集并检查版本、包名、大小/SHA512 与本次已验文件；Mac 双架构可能竞争同名更新描述，不能把任一 builder 的最后上传结果当成完整描述。元数据合并/检查及 publisher 本轮尚未实现。

上述步骤不新增自动发布授权。汇总通过、最低系统验收、用户/既定发布流程的授权是三件事，不能互相替代。

## 五目标总表合同

| 目标 | 复用原生入口 | 必留发行文件 | 安装入口 | runtime 必须覆盖 | 数据与平台关闭 |
| --- | --- | --- | --- | --- | --- |
| win32-x64 | xray-product | NSIS | 真实安装的同 SHA 包 | 普通 22 项、共享 9 项及 startup/ABI/清理 | 同 job A-B-A；真实 B-D-B |
| darwin-arm64 | xray-product | DMG、ZIP | 两种安装副本及签名封装 | DMG 普通矩阵、ZIP 共享矩阵；同 payload | 同 job A-B-A-B；真实 B-D-B |
| darwin-x64 | xray-product | DMG、ZIP | 两种安装副本及签名封装 | DMG 普通矩阵、ZIP 共享矩阵；同 payload | 同 job A-B-A-B；真实 B-D-B |
| linux-x64 | xray-linux-product | AppImage | 实际 FUSE/AppRun smoke | **挂载包**普通和共享双浏览器矩阵 | 同 job A-B-A-B；真实 B-D-B |
| linux-arm64 | xray-linux-product | AppImage | 实际 FUSE/AppRun/scoped policy smoke | **挂载包**普通和共享双浏览器矩阵 | 同 job A-B-A-B；真实 B-D-B |

`contract.json` 固定上述目标、工具链、六个 payload 摘要和必须证据种类。`PASS_MOUNTED_APPIMAGE_PRODUCT_MATRICES` 与 `PASS_PLATFORM_DISABLED_ROUNDTRIP` 是**未来生产端必须实现的结果合同**，当前没有这些真实通过报告。现有 `PASS_APPIMAGE_MOUNTED_SMOKE` 只可满足安装入口这一行，不能满足 mounted runtime。基线构建的 `PASS_BASELINE_SOURCE_PACKAGE_PREPARATION` 不能满足 data-roundtrip。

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

这是一层汇总合同，不是自签证明系统：认证下载必须发生在已有受信任 Actions/收集流程，生产端须由已审查 native job 执行。把伪造 JSON 与伪造包一起交给本地工具，无法获得真实执行或发布授权。本轮未提供将现有不完整报告自动包装成 PASS receipt 的生成器，也未把汇总器接入发布 job。

## 当前阻断与验证边界

- 五目标同一候选的标准 receipt 和实际发行文件保留尚未接入；已有工作流主要上传 JSON/日志，不能用于发布时重新构建替代。
- M5 真实 AppImage mount/smoke 阶段已接入实现，mounted 双浏览器完整矩阵仍是未完成门槛；smoke 绿色不能关掉它。
- M6 当前只有真实 Windows A 准备与往返入口，完整 A/B/A、POSIX A/B/A/B 和真实 disabled D 变体尚未形成五目标通过证据。
- A、B 若版本字符串相同，数据往返不证明安装器版本比较、升级/降级 UI 或自动更新；这些发行说明必须单列，不能借本汇总结果宣称已验。
- macOS 13 是用户延期的独立待验项。当前系统上的五目标候选可继续推进，完整最低系统兼容性仍为 false。

本地 `test_aggregate.py` 使用合成 JSON 和小字节文件，验证缺目标、改包、错 run/source/工具链、仅 workflow 绿色、错误安装路径、缺真实浏览器矩阵、未知清理、把 smoke/基线准备当完整通过、伪基线、环境变量 disabled、路径逃逸和未经验证的签名声明都会拒绝。它不形成任何产品验收证据。
