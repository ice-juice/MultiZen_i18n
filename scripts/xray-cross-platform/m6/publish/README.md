# 已验收候选的发布方案

本目录提供离线发布计划、更新器元数据派生、GitHub 草稿上传和最终发布 transport，以及待评审的工作流副本。它不创建或移动 tag，不构建产品，不删除或覆盖 Release 资产。

`release-workflow.proposed.yml` 和 `release-workflow.patch` 保留评审副本；根任务已将评审后的流程接入 `.github/workflows/release.yml`。推送 tag 仅执行 tag、版本和源码预检，不运行 native job，也不产生发行候选。完整五目标验证从指向已有稳定 tag 的 `workflow_dispatch` 启动，必须显式选择同候选 SHA 的正常 K2a 和 KF01–KF04 五个前置 run ID。草稿及最终发布仍须显式输入授权并满足门禁。本轮没有运行 GitHub 发布写入，也没有执行真实产品更新器升级。

## 执行顺序与权限

1. 精确验证现有 `refs/tags/v<version>`、该 tag 指向的 commit、`GITHUB_SHA`、桌面 `package.json` 版本和已提交的 publisher 源码。仅支持稳定版本；当前更新器 `allowPrerelease=false`。
2. 预检拒绝缺失、重复、非正整数或当前 run ID，并按 KF01、KF02、KF03、KF04 固定顺序传入。只调用一次 `xray-product.yml`：两个 Mac 使用 business 和原前置 ID；Windows 使用 gate，Keychain 前置参数为空。仅 `workflow_call` 提供默认 false 的 `business_include_windows`，只允许 business、完整 release receipt 和已有稳定 tag 上的显式 dispatch 同时成立。Mac 原件 intake 继续核实同源码、两架构、原始 attempt 和完整闭环。`xray-linux-product.yml` 保持现有单次 `dual-browser` 调用，五目标均要求完整 native receipt。
3. 原生构建和全部验收通过后，复用 `m6/intake-native-artifacts.py` 下载**当前 run / attempt** 的五个 artifact，复用 `release/assemble.py` 组合原字节。
4. 重跑现有 `release/aggregate.py`，要求五目标和全部必选 gate 通过。验证保存的 API 清单、ZIP digest、ZIP 内原始 receipt、assembly wrapper 以及真实包字节之间的一致性。写入之前还会向认证 API 读回五个 artifact 元数据。
5. 从七个原包派生四个通道文件和三个外部 blockmap，生成 `publish/plan.json`。安装包不另拷贝、不重打包。文件路径仍指向 assembly 中的原文件，公开名称是显式别名。
6. `--authorize-draft` 或工作流 `authorize_draft=true` 才允许创建/续传草稿。默认均为 false。tag push 仅预检；缺少 dispatch 前置选择或任何 native job 失败，汇总与 publisher job 均不运行。
7. `--authorize-publish` 或工作流 `authorize_publish=true` 才会进入最终发布；还必须通过独立的 release qualification。缺资格时，在创建草稿等任何写入之前拒绝。

只有最后一个工作流 job 请求 `contents: write`；native job 仍只读。使用已有 `GITHUB_TOKEN`，不新增 secrets、证书或 GitHub Environment。`aggregate.publicationAuthorized=false` 原样保留，显式操作授权单独处理，不更改或冒充聚合器的授权结论。

接线必须先提交并冻结候选 SHA，再取得该 SHA 的 K2a、四项 K2b 和 K3；先前 SHA 的通过结果只能作为其原范围证据保留。普通 gate/fault/business 开发入口的默认矩阵和拒绝条件保持原样。当前接线只有本地 YAML、输入预检和既有发布合同验证，尚不代表同次五目标发行或正式发布验收通过。

## 更新器需要的十四项资产

| 已验收角色 | 公开名称 | 派生文件 |
| --- | --- | --- |
| Windows x64 NSIS | `MultiZen-win-x64.exe` | `.exe.blockmap`、`latest.yml` |
| Mac x64 DMG / ZIP | `MultiZen-mac-x64.dmg`、`MultiZen-mac-x64.zip` | `.zip.blockmap`、共同的 `latest-mac.yml` |
| Mac arm64 DMG / ZIP | `MultiZen-mac-arm64.dmg`、`MultiZen-mac-arm64.zip` | `.zip.blockmap`、共同的 `latest-mac.yml` |
| Linux x64 AppImage | `MultiZen-linux-x86_64.AppImage` | `latest-linux.yml` |
| Linux arm64 AppImage | `MultiZen-linux-arm64.AppImage` | `latest-linux-arm64.yml` |

共七个 payload、四个 YAML、三个外部 blockmap。Mac 的固定 DMG 名称直接匹配 `UpdaterService.downloadUrlFor()`。Windows/Linux 名称匹配现有 builder 配置和固定下载链接；producer 内部的带版本名称保留在 receipt 中，不能当作公开别名静默替换。

YAML 使用 JSON 子集编码，已通过仓库所装 `js-yaml` 验证；`electron-updater@6.8.9` 可读取该结构。Mac 通道同时列出两个架构，ZIP 项排在 DMG 项前。每一项的 SHA-512、大小和 URL 都绑定一个唯一的已验 payload。`releaseDate` 使用精确 candidate commit 的提交时间，因此同一个计划重复派生不会改变时间戳。

外部 blockmap 使用锁定的 `app-builder-bin@5.0.0-alpha.10`，明确传入 `--output`；派生前后核对源包和工具的完整哈希及文件身份。验证器还逐块读取原包，用实际 v2 算法 `BLAKE2b(digest_size=18)` 核对每个 checksum，无法靠重写 receipt 和整体 hash 掩盖错误 blockmap。

AppImage 只读末尾四字节的大端长度和已有 raw-deflate blockmap，核对覆盖范围和每个块的真实字节，生成 `blockMapSize`。不调用会向源包追加 blockmap 的命令。未带有效嵌入式 map 的候选直接阻止发布计划，不能默默退化成全量下载。

Mac 继续采用 ad-hoc 签名和手动 DMG 安装；不启用自动下载安装，不声明 Developer ID、公证或 Keychain 升级兼容已经完成。

## 草稿续传与最终发布

Release body 保存整个计划的 SHA-256，绑定 commit、版本、原始 intake 和十四项资产。只复用完全相同计划的同一草稿。已发布的不同内容、同名不同哈希文件、重复资产、未知额外资产、未完成的 `starter` 资产都会拒绝；没有删除、`--clobber` 或覆盖分支。

原有 Conventional Commits 发布说明继续由该 candidate 中的 `scripts/release-notes.sh` 生成，正文也包含在计划哈希中。工作流 checkout 保留完整历史与 tag，不再在构建失败时单独创建或改写公开 Release 说明。

创建/上传 POST 的网络结果未知时立即停止，不自动再发一次。下一次对**相同计划**执行时先读取已有草稿和资产；已经上传且哈希相同的项跳过。401、403、429、5xx 和网络异常不当作 404。只有实际 404 才进入认证草稿列表查找；列表读取失败同样阻止创建。

每个远端文件通过认证资产 API 的 `sha256:` digest 验证；API 未提供 digest 时，读取实际资产流计算 SHA-256。下载跳转仅允许 GitHub 的资产存储域，跨域请求不携带 Authorization。最终记录全部十四项资产的名称、ID、大小和 SHA-256。

最终 promotion 前再次验证所有本地证明、全部远端资产和远端 tag，然后仅执行 `draft=false, prerelease=false, make_latest=true`；操作后再次读回 Release 和十四项资产。结果未知不自动重发 PATCH，后续调用通过已发布资产的精确核对确认状态。

## 当前尚未完成的资格与重跑边界

目前聚合器固定给出 `minimumOsValidationComplete=false`，没有已验证的 `installerSemverValidationComplete=true`。因此即使将来五目标当前范围全部 PASS，本版 CLI 的最终发布仍会阻止，并明确列出 macOS 13 等最低系统和安装器版本升级未验收。要解除，必须先扩展原有证据适配器，以真实原生结果证明这些资格；本目录没有任意 qualification JSON、`--force`、可伪造 PASS 的工作流输入或最低系统版本上调。

最终网络 transport 已实现并有 mock 验证；这不代表资格适配器已经完成。Developer ID / notarization 仍未验证，当前分发策略明确为 unsigned / ad-hoc，不把这些声明转换成可信签名发布。

现有 intake 严格要求当前 attempt。GitHub 的“只重跑失败 job”可能保留较早 attempt 的 native artifacts；本方案会拒绝混用。当前工作流应完整重跑验收，且重新构建后的文件若与同 tag 既有草稿不同，会明确冲突，不能覆盖。若要跨 attempt 续传**原来相同的已验字节**，需另行实现并评审明确的原 run/attempt 恢复入口；目前不伪造 attempt、不重标旧 receipt。transport 的幂等性已验证，跨 attempt 的 CLI 恢复尚未实现。

## 本地小测试

复用 `release/test_aggregate.py` 的五目标证据、现有 intake extractor 和 assembler；不新增原生验收框架。测试仅使用临时小文件、模拟 API 和本机已装工具，不下载依赖、不运行真实产品。

```text
python -B -m unittest discover -s scripts/xray-cross-platform/m6/publish -p test_publish.py -v
```

设置 `PUBLISH_TEST_NODE` 指向已安装的 Node 22.23.5，可以同时执行锁定 app-builder 的真实小文件 blockmap 派生及已安装更新器 YAML 解析检查。未设置时只有这两项显式跳过。工作流是否实际可运行、真实安装包更新/差分下载、GitHub API 的真实读写和最终 Release 仍需后续环境验收。
