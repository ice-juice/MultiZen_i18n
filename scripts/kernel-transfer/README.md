# 内核离线导出与导入

设置 → 内核管理为 CloakBrowser、Camoufox 分别提供“导出离线包”和“导入离线包”。导出产生 `.mzkernel` 文件，分享后可在兼容系统上直接导入，无需再次下载内核。导入的是 MultiZen 导出的专用包，不是任意 ZIP、系统安装器或浏览器环境归档。

仅导出内核安装树；环境、Cookie、代理库与 Camoufox 的每环境搜索候选目录都位于其他目录，不参与导出。完整性清单不记录用户本机绝对路径。Camoufox 必须匹配当前应用固定版本；CloakBrowser 使用包内的已安装版本。平台和实际可执行文件架构均检查；Windows arm64 可接受现有 x64 兼容内核。

## 文件与安装约束

格式为 gzip 压缩的流式 tar：首项 `manifest.json`，随后仅含清单中的 `payload/` 文件。schema 1 记录内核、版本、系统、架构、入口相对路径，以及文件大小、SHA-256、权限和受限内部链接。解压内容上限 8 GiB，清单上限 8 MiB，最多 50,000 项。元数据扩展头另有小上限，不允许 PAX 改写文件大小、设备文件或硬链接。

共享包不被冒充为官方签名资产。在线下载仍使用现有官方摘要校验；离线导入经过用户的来源信任确认，逐文件摘要用于发现传输损坏。包内程序在预览和安装过程中不会被执行。

导入先写入独立暂存目录，完整校验后才替换安装树。旧树保留到安装标记提交；失败回滚，并使用受限目录名的日志在下次启动恢复中断操作。损坏恢复记录不会使程序直接退出，设置页会显示内核恢复错误。

同内核的导入/导出与下载、更新互斥。导入还检查正在启动、运行或关闭的环境；期间新的启动被拒绝。导入后清除过期更新提示，并使基于旧安装发起的更新查询失效。

## 验证入口

在 `<项目根目录>/apps/desktop` 执行：

```text
yarn test:kernel-transfer
yarn typecheck
yarn check:i18n
node node_modules/electron-vite/bin/electron-vite.js build
node scripts/test-kernel-transfer-electron.mjs --source-user-data <含已安装内核的用户数据目录>
```

最后一条只读来源内核目录，在独立临时用户数据目录中测试接收端。文件选择与信任确认对话框的返回值由测试夹具提供，真实 UI、IPC、归档处理、安装和重启识别均使用产品代码。不会操作来源环境，也不会自动启动导入的内核程序。可用 `--packages-dir <已有测试离线包目录>` 重用同一批已导出文件做后续接收端回归。

实际报告与截图保存在 `docs/audit/evidence/kernel-transfer/`。Windows 实测不能代替 macOS/Linux 原生验收；正式 Release 继续等待 Xray 跨平台最终验收。
