# 正式发行与更新源

应用更新源为 https://github.com/ice-juice/MultiZen_i18n/releases 。运行时、包元数据和构建配置由 `check-source.mjs` 校验。

发行范围由已提交的 `scripts/app-release/policy.json` 固定。首次发行 Windows x64、macOS Intel 和 Apple Silicon，最低 macOS 15；Linux 和 macOS 13/14 不在首发支持范围。该决定不改写原 M6 历史验收记录。macOS Chromium 首发仅开放英语（美国），其余语言使用 Firefox。Windows 新生成的 Firefox 指纹默认使用 1920×1080。现有或显式选择的小屏幕如果容纳不了原生窗口，启动会明确拒绝，需用户选择更大的屏幕预设。已有指纹不会自动改写；每次 Mac Chromium 启动仍执行原生页面、同源/跨源 iframe、专用/共享/服务 worker 语言一致性验证。

## 发布操作

1. 合并要发布的代码到 main，更新 `apps/desktop/package.json` 的稳定版本。保持固定旧版升级基线；Windows 验证读取实际候选版本，不要求永久固定 0.4.7。
2. 创建指向该提交的唯一 `v<version>` tag 并推送。tag push 默认运行 `build`，不创建公开 Release。
3. Actions 自动完成发布合同测试、两架构 Mac 原生语言与真实驱动重复重启验收、两架构 macOS 正常验收、四种故障验收，再构建 Windows 和两个 macOS 的原生发行候选。
4. 在 `Release accepted native candidate` 手动运行时，使用相同版本 tag，选择操作：
   - `build`：完整构建与验证，不写 Release。
   - `draft`：完整构建与验证，上传草稿。
   - `publish`：完整构建与验证，直接公开发布。
   - `resume-draft` / `resume-publish`：填写原始 release run ID 和 attempt，从原产物恢复上传或发布，不运行原生构建。
5. 发布成功后检查 Releases 的附件、SHA256SUMS.txt 和 Actions 的 publication audit。

示例（安装并登录 GitHub CLI 后）：

```sh
gh workflow run release.yml --repo ice-juice/MultiZen_i18n --ref v0.4.17 -f operation=resume-publish -f source_run_id=原始运行ID -f source_run_attempt=1
```

## 验证与失败恢复

每个首发目标必须通过原有原生产品、安装、数据升级/回退、禁用策略、真实加密存储与清理检查。Windows 读取保留的真实 NSIS 升级原始证据；macOS 读取 DMG/ZIP 安装及 A-B-A-B 应用替换原始证据，并要求在声明的最低 macOS 版本运行。发布阶段重新读取这些证据，不能只填 PASS。

Mac 正常与故障前置验收遇到 GitHub 明确的运行器分配失败时，最多自动重试三次。必须同时确认作业未分配运行器、没有执行步骤，并具有对应的容量错误；真实测试失败和用户取消不会触发重试。重试会重新运行该验收任务的全部架构，产物仍严格绑定同一 run / attempt。四种故障分两批执行，每批最多使用四台 Mac 运行器。

最终 `native-desktop` 矩阵若因未分配到运行器而失败，选择 release 工作流的 **Re-run all jobs**。仅重跑失败的平台会令三个发行包来自不同 attempt，发布器会拒绝。`resume-publish` 仅适用于某一原始 run / attempt 已有全部三平台合格产物、但上传或公开发布尚未完成的情况。

恢复入口要求原 run / attempt 已结束、属于本仓库 release 工作流、源码与当前 tag 完全相同。每个原 artifact 的 API SHA-256、ZIP、原始 receipt 和安装包重新核对。删除或过期的 artifact 不能恢复，需使用新版本候选重新验收。

前置验收状态查询遇到临时 500/502/503/504 或网络错误时，最多尝试四次，间隔 2、4、8 秒；认证、限流和重定向错误立即停止。

发布使用 Actions 自带的 `GITHUB_TOKEN`，仅发布作业授予 `contents: write`。仓库查询验证准确的仓库身份；安装令牌可能缺少用户级 `permissions` 或将其中各项全部返回为 false，这些字段不能代表令牌的写入权限。每次创建、上传和发布均由 GitHub API 校验实际权限，401/403 立即停止，写请求不自动重试。

已有同名不同字节的 Release 资产拒绝覆盖。未知 POST/PATCH 结果不自动重发；再次执行相同原 run / attempt 时先读回并核对已经上传的文件。不要用新构建的不同安装包替换既有草稿。原生 artifact 保留 90 天。

首发附件共 11 个：5 个安装包、2 个更新 YAML、3 个 blockmap 和 SHA256SUMS.txt。Mac 两架构共同使用 latest-mac.yml，Windows 使用 latest.yml。Linux 验收适配器就绪后才可加入发行策略，缺验收时继续拒绝。

Windows 未签名；macOS 为 ad-hoc 签名和手动 DMG 安装，不声明 Developer ID 或公证。真实手动安装/应用升级和更新元数据验证不等同于自动更新端到端验收。

## 本地检查

```sh
node scripts/app-release/check-source.mjs
node --test scripts/app-release/release-contract.test.mjs
python -B -m unittest discover -s scripts/app-release -p 'test_*.py'
python -B -m unittest discover -s scripts/xray-cross-platform/m6/publish -p test_publish.py
```

本地发布器测试使用模拟 API，不会创建 Release。真实发行结果以 GitHub Actions 原生验收及 publication-result.json 为准。
