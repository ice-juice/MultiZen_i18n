# Windows x64 M6 原生验收

本轮范围为 Windows x64、当前用户、手动 NSIS 安装；A 为固定历史 0.4.6，B 为包含最新修复的 0.4.7，D 为仅改变声明平台策略的 B 变体。自动更新、最低 Windows 版本、Windows ARM64 和可信签名单独验收。单平台通过不授予五平台 M6 或正式发布资格。

当前实现包括 Windows 独立入口、完整收据强制检查和只读原件复核。原生结果以 `progress.json` 的 `m6.windowsAcceptance` 中确切候选和 run/attempt 为准。历史 run `47336918971` / `3f4d71b` 六项已通过，不代替本轮结果。

## 冻结与启动

固定已提交的候选、Node 22.23.5、Yarn 4.5.0、Electron 33.4.11、SQLite 11.10.0 和锁文件。先通过工作流选择、安装合同、兼容往返、原包保留及发布合同测试。实际安装仅允许 GitHub 托管原生 Windows runner；不在日常开发机安装，不改变用户已有注册或数据。

两种入口执行同一个 `xray-product.yml`，只分配 Windows：

- 手动 dispatch：`target_scope=windows-x64`、`mac_keychain_validation=gate`，Mac 前置字段留空，故障选项保持默认未使用值。
- 固定分支：创建 `ci/windows-m6/<完整64位候选SHA>`，使其指向名称中的同一 SHA；`xray-windows-m6.yml` 只接收新建事件，核对源提交后以 `require_release_receipt=true` 调用产品工作流。更新或删除已有分支不运行。无需 API 写入凭据，也不触碰已有验证分支。

工作流只读仓库及 Actions，原生构建始终 `--publish never`。执行中不移动候选。源码修改产生新候选和新运行；不混合不同 run/attempt 的原件。

## 同一个原生 job 的顺序

1. 冻结源文件和工具链，正常构建 B 并真实 NSIS 安装；检查完整资源、Electron/SQLite ABI、真实 safeStorage、preflight，运行普通 22 项及共享 9 项浏览器矩阵。
2. 从固定历史对象构建完整 A，以专用数据目录执行 A→B→A，要求 12 次真实认证请求及数据/引用/密文持续可用。
3. 正常构建策略变体 D，执行 B→D→B，要求 9 次认证成功、3 次明确拒绝；D 不回退直连，恢复后原配置与凭据可用。
4. 使用两个原始 NSIS 安装器，在同一路径执行 A→B→A→B，版本为 0.4.6/0.4.7/0.4.6/0.4.7；四阶段 16 次认证成功。起点已存在 M4 安装的 B，第一次转换实际为 B→A，不称为 A 干净首次安装。
5. 验证最终 B 的字节、属性、注册表和任务数据，确认应用、runtime、测试 peer 与端口回收。保留真实受测 NSIS，不重新打包。
6. 收集认证的 run/job API 原文，生成六项完整收据，独立复核并成功上传 `xray-native-release-win32-x64-<attempt>`。只显示绿色页面而缺原件或安装包不通过。

任一步失败或未知，保留原始结果和有界诊断；不重置数据库、不替换密钥、不回放快照、不自动重放安装。后续清理成功不能改写原失败。

## 独立复核与保留

按认证 API 返回的精确 run/attempt/artifact ID 下载、验证 ZIP 摘要和安全解包，保持原始 JSON 字节。使用候选自身已提交的审查工具：

```text
python -B scripts/xray-cross-platform/m6/review-windows.py --bundle <已核验Windows包目录> --source-repository <包含候选对象的仓库> --output <新的review.json>
```

工具重新从本地 Git 对象计算完整清单、锁文件及版本，核对审查工具来源，再调用既有单目标适配器。它检查 product、installation、runtime、data-roundtrip、platform-disabled、installer-semver 六项及 updater 原配置、NSIS 摘要。输出只能是 `PASS_WINDOWS_M6` 或 `BLOCKED_WINDOWS_M6`，不会修改原件、执行产品、联网或覆盖已有结论。托管 job 同样在上传前执行这一步，结果作为 `windows-review.json` 保留。

主线现有 23,309 个 Git blob、648,675,303 字节，已超过旧源码清单的 20,000 文件/512 MiB 限额。保留所有 blob，把专用上限明确改为 32,768 文件、1 GiB 总源码、8 MiB tree listing、32 MiB canonical manifest；单 blob 仍为 32 MiB，普通报告仍为 2 MiB。五目标齐全规则与所有资格标记不变。

报告和摘要提交到新的 Windows native-review 目录；NSIS 保留在本机验收目录和 CI artifact，及时下载以免过期，不提交大型二进制。报告区分原始 run 中的 `in_progress` API 快照与最终运行状态，不回填历史原件。`m6.windowsAcceptance` 记录实际来源和结论；全平台进度、最低系统、自动更新及发布授权保持独立。
