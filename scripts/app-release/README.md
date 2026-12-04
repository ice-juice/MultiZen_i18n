# MultiZen 更新源与发行衔接

唯一应用更新源为 https://github.com/ice-juice/MultiZen_i18n/releases 。运行时来源集中在 `apps/desktop/src/shared/releaseSource.json`；`UpdaterService` 显式设置 GitHub provider、stable/latest 通道并禁止降级，应用代理探测和界面链接共用来源。builder、包元数据和当前安装文档由 `node scripts/app-release/check-source.mjs` 校验。

应用更新与浏览器内核/Xray core 的官方资产是不同契约。后者保留已验证的上游版本与摘要，不把不存在的资产地址替换进本仓库。

## 当前发布限制

用户要求等 Xray 跨平台开发完成后再发 Release。目前 Xray 独立分支 M6 尚未完成，旧的“创建公开 Release 后并行构建上传”流程已改为只读检查；没有创建 tag、草稿或正式 Release。普通 electron-builder 发布模式只允许草稿；项目 `build:*:publish` 入口拒绝直接发布，避免绕过已验收产物发布器。

`check-readiness.mjs` 是提前检查，要求本仓库、稳定 tag 与桌面版本匹配、M0–M6 完成和对应验收状态；它不授予最终发行资格，也不写 GitHub。不能仅修改状态字段来取代实际验收。

## Xray 完成后的同一次发布

合并 Xray 工作时，以其 `.github/workflows/release.yml` 中已验收候选发布流程为最终工作流，加入本目录的更新源检查，保留原有 native receipt、原包字节与资格审查。不要恢复旧并行 builder 直接公开发布的流程，也不要用本目录的提前检查代替 Xray 聚合器。

目前 Xray 分支已有 `m6/publish/publish.py` 及五目标验收、组装、发布方案。最终必须接入同一候选的七个原始安装包、四个更新 YAML 和三个外部 blockmap；Mac 两架构共用的 `latest-mac.yml` 由聚合器合并，不能被两个构建任务互相覆盖。Windows 为 `latest.yml`，Linux 为 `latest-linux.yml` / `latest-linux-arm64.yml`。

完成资格审查后，以用户本次“Xray 完成后再发布”的授权执行最终 Release。版本、tag、源提交与验收原包必须匹配。可继续使用固定公共别名 `MultiZen-win-x64.exe`、`MultiZen-mac-{x64,arm64}.{dmg,zip}`、`MultiZen-linux-{x86_64,arm64}.AppImage`。不得用工作区的新构建冒充原来已验收的字节。

Windows NSIS / Linux AppImage 保留自动下载和重启安装；Mac 当前签名策略仍只检查并引导手动下载对应 DMG。首个正式发布之前显示“暂无可访问的正式发布版本”，缺更新 YAML 时提示发布文件不完整。

## 本地验证

```text
node scripts/app-release/check-source.mjs
node --test scripts/app-release/release-contract.test.mjs
cd apps/desktop
yarn test:updates
yarn typecheck
yarn check:i18n
```

实际 GitHub Release 写入、覆盖升级和真实差分下载须在 Xray 最终候选阶段验收；本轮不对这些未执行项宣称通过。
