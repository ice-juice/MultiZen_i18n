# Windows 原生 NSIS 版本往返

2026-12-10 状态：本入口已接入真实 `xray-product.yml`，历史候选 `3f4d71b` 的 run `47336918971` 已通过四阶段原生安装及原包复核。旧的 proposed 片段仅为设计记录。最新候选需重新取得同提交证据；Windows 独立入口与复核命令见 [Windows M6 验收](../windows-acceptance.md)。

本入口只验证 Windows x64、当前用户、手动 NSIS 覆盖安装。使用两个固定安装器，运行 A 0.4.6 → B 0.4.7 → 同一个 A → 同一个 B；每次都真实安装后从同一安装路径启动。没有自动更新、Mac/Linux 版本升级、最低系统、可信签名或发布资格的通过声明。

本地验证只使用小文件、原打包器的元数据 afterPack 回调和模拟安装器，不在开发机安装产品。完整安装入口同时要求原生 Windows x64、GitHub hosted runner、当前 source/run/attempt、product job 与显式 hosted-install 参数；本地与 self-hosted 均拒绝。

## 正常包及 B/D 配对

`m4/run-product-ci.py` 继承已提交的 builder publish 配置；不再写入 `publish:null`。Windows 改为 x64 配置的正常 NSIS 目标，所有平台继续明确使用 `--publish never`。原生构建子进程无发布凭据。锁定 25.1.8 的真实 `PublishManager` 小测试确认：正常 NSIS 的 afterPack 会生成配置且不创建 publisher，`dir` 或 `publish:null` 不生成该文件。

`candidate.json` 新增 `updaterConfigSha256`；原文件保存在 `package/app-update.yml`，解析与来源证明在 `package/updater-config.json`。只读检查器拒绝其他 provider/repository、凭据、虚构 publisherName 和错误 cache 名。cache 名由真实锁定 `sanitizeFileName('@multizen/desktop')` 得到 `@multizendesktop-updater`，不改产品名称。

Windows `nsisInstaller` 绑定正常构建输出的路径、SHA256、大小、配置摘要和 `publish=never`。安装验证器不重新打包，仍在首次安装前拒绝所有已有产品注册。M4 producer 的 `mode` 为 `normal-package-existing-installer`，其 installer 路径现位于正常产品 OUTPUT，而非旧的 installation/producer 目录。

Windows D 正常构建相同 x64 NSIS；Mac D 正常构建 DMG/ZIP。两者继续只改变已声明的 policy 源文件，并对 B/D 包内原始 updater 文件进行完整 SHA256 配对。配置在正常构建/签名阶段生成，验收后不注入。新 helper 已加入实际 Windows/Mac verifier 的冻结依赖。D 档案仅为正常打包证明，不因生成安装器而声称已经执行 D 安装验收。

## 执行与保护

1. `ci.mjs record` 紧随 M4 的源代码记录，早于依赖安装。合并现有 M4 和 compatibility 冻结依赖，并额外冻结本入口全部源码；逐组验证它们确实属于当前 Git commit。
2. `prepare` 消费同 job 已通过的 M4、应用 A/B/A、禁用策略 B/D/B。A 使用确切 `6ff86bcc…` 的既有私有导出树，执行其原始 `package-stage.mjs --installer`。不传 `--reuse-stage`，避免旧脚本固定 output 覆盖原 A；新旧 A 的源码和旧 A 完整目录均前后复核。A 的版本、源码、锁文件、加密域不改。B 直接使用 M4 实际已安装验收的原 NSIS。
3. 两份原始 payload、两个 installer、source receipts、当前身份和 prerequisite gates 均冻结。用于测试节点和只读进程观察的 B core/host 来自安装目录外的不可变原始 payload，避免 Windows 正在执行的文件阻塞 NSIS 内部卸载。
4. 首次 A 安装之前，安装目录必须仍是本次 M4 已验 B。要求同 appId/GUID、八组完整注册表视图、HKCU 当前用户安装、精确安装位置和版本、完整文件清单；不允许把任意已有安装冒充本任务所有物。
5. 观察原 B 的 Windows R/H/S 属性。任何 readonly 位都在覆盖前拒绝；没有 chmod、attrib、ACL 调整。M4 Windows 本身没有 Mac 的只读 chmod 行为，但入口仍以实际原生观察为准。
6. 依次执行原 A、原 B、原 A、原 B。固定 `/S /currentuser /D="<原 M4 安装位置>"`，`/D` 仍最后；继续使用已审计的 Unicode CreateProcessW 和独立 kill-on-close Job。让 NSIS 自己调用旧卸载器；不手动卸载、不删除注册表、不传清数据或强行启动参数。
7. 每次安装后核对 registry DisplayVersion、完整 payload、installer 和 updater 原字节，再运行真实已安装应用。四阶段分别验证同一 SID/profile、同一个 userData 目录身份、真实 safeStorage 可用性、节点与实例 enabled 意图/引用、四条受控认证线路和关闭后的原密文。没有 DB 写入、密钥替换、资料重置或回放。
8. 最后恢复与原 M4 B 完全相同的字节和保护属性，确认全部应用/runtime/peer 和端口已回收。`gate` 在真实文件系统上独立重查。未恢复 B、任何 UNKNOWN/清理失败都不能继续 retention。

由于 M4 已在同一 job 首次安装了 B，准备 A 的那次操作是 B→A 覆盖安装，不宣称 A 的干净首次安装。最终再次安装 B 既验证恢复，也恢复后续产物取证所依赖的原路径与原载荷。

安装器结果未知时，session 保留 pending/FAILED，禁止直接重放；不自动修复、不删除现场。应用阶段失败时停止后续阶段，`originalBRestored` 不会被伪置 true。runner 销毁负责最终隔离环境清理，失败不能转换为资格通过。

安装器非零退出复用 Windows M4 的有界只读 crash 查询，分别写入 `<阶段名>-crash.json` 并由 collector 白名单收集。最多查询 32 个相关时间窗事件、保留 8 条精确进程/报告关联结果、超时 10 秒；不导出原始日志、账户或 dump。诊断仅解释失败现场，不重试安装、不替代失败结果，也不授予任何安装资格。

## Root 接入点

本目录的 `workflow-steps.proposed.yml` 保留历史评审片段；真实工作流已在 Windows source record 后冻结本入口，现有 A/B/A 和 B/D/B gate 后运行 prepare/run/gate，receipt/retention 要求安装 gate 成功。Windows 总 job 预算为 195 分钟；安装执行步骤为 47 分钟，独立恢复核验为 6 分钟。Windows 单独模式还强制 API 取证、独立收据复核及 artifact 上传全部成功。

Root 需在 producer/资格适配器中：

- 读取 Windows `gate.json`、`runtime.json`、`preparation.json`、`final-session.json`、`admission.json` 和四份 ciphertext 原报告，重核 source/run/attempt、raw SHA、四阶段、两个固定 installer 和原 B 恢复。gate 提供平面的 `runtimeSha256`、`preparationSha256`、`finalSessionSha256`、`environmentSha256`、`admissionSha256`，以及 executionId。
- 仅将结果写入 `win32-x64` 的 `NSIS_PER_USER_MANUAL` 资格。版本序列固定为 0.4.6/0.4.7/0.4.6/0.4.7，16 次真实认证请求。Mac/Linux 保持各自未验收，不从这一项推导全平台 `installerSemverValidationComplete=true`。
- 所有目标的 updater config 原文件及检查报告作为独立包内证明，绑定当前真正分发字节。`PASS_PACKAGED_UPDATER_CONFIGURATION` 与真实更新器检查/下载/安装/重启验收是不同结论。自动更新、macOS 13、Developer ID 等原限制继续保留。
- 将 `m6/installer-compatibility/**` 加入相应 workflow 路径过滤。本目录没有改真实 workflow、release/publish、Linux 或 Keychain 执行模块。

## 小测试

```text
node --test scripts/xray-cross-platform/m4/installation/windows/updater-config.test.mjs
node --test scripts/xray-cross-platform/m6/installer-compatibility/runtime-contract.test.mjs
python -B -m unittest discover -s scripts/xray-cross-platform/m6/installer-compatibility -p test_installation.py
python -B -m unittest discover -s scripts/xray-cross-platform/m4/installation/windows -p test_windows.py
```

模拟安装器测试只复制任务临时目录中的少量假字节，验证四次顺序、错误成功返回、readonly 拒绝、不同 installer 和缺 B 恢复的失败关闭边界。测试不会执行 NSIS、读写系统注册表或运行真实产品。完整原生结果必须由下一候选 CI 取得。
