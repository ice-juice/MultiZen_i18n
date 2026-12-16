# 正式发行与更新源

应用更新源为 https://github.com/ice-juice/MultiZen_i18n/releases 。运行时、包元数据和构建配置由 `check-source.mjs` 校验。

发行范围由已提交的 `scripts/app-release/policy.json` 固定。首次发行 Windows x64、macOS Intel 和 Apple Silicon，最低 macOS 15；Linux 和 macOS 13/14 不在首发支持范围。该决定不改写原 M6 历史验收记录。macOS Chromium 首发仅开放英语（美国），其余语言使用 Firefox。Windows 新生成的 Firefox 指纹默认使用 1920×1080。现有或显式选择的小屏幕如果容纳不了原生窗口，启动会明确拒绝，需用户选择更大的屏幕预设。已有指纹不会自动改写；每次 Mac Chromium 启动仍执行原生页面、同源/跨源 iframe、专用/共享/服务 worker 语言一致性验证。

## 选择工作流

`Desktop checks and internal preview` 在 main 推送和 PR 上检查类型、翻译与发布契约。每周日新加坡时间 04:17 还会执行原生产品和 Mac 指纹回归。手动勾选 `quick` 可并行制作三个平台的内部预览包，保留 7 天。预览作业只有读权限。

`Release accepted native candidate` 负责正式候选。三个平台共用已提交的版本和策略。`qualification` 可选以下范围。

- `full` 对两个 Mac 架构分别准备一次旧版 A、候选 B 和禁用策略对照 D。两个生产作业各自完成正常 Keychain 验收及独立恢复。四个场景各使用独立的原生运行器，下载原始签名应用、核对收据、文件清单和签名，再执行场景并检查恢复。最后由生产作业进行真实升级回退和清理验收。
- `standard` 默认与已公开的完整验收版本比较。仅版本号递增和白名单内的文档、样式、翻译改动可省去四项故障注入。两个新架构的正常验收、升级回退、安装、签名检查和指纹验证仍执行。基线缺失、源码不匹配或改动超出白名单时自动执行 `full`。写入 Release 前再次检查计划中固定的基线和源码差异。
- `quick` 仅允许配合 `build` 生成预览包。正式版需要使用版本标签。

## 发布操作

1. 合并要发布的代码到 main，更新 `apps/desktop/package.json` 的稳定版本。保持固定旧版升级基线；Windows 验证读取实际候选版本，不要求永久固定 0.4.7。
2. 创建指向该提交的唯一 `v<version>` tag 并推送。tag push 默认运行 `build`，不创建公开 Release。
3. Actions 验证版本、类型、语言和发布契约，执行两架构 Mac 原生语言与真实驱动重复重启验收，随后并行构建 Windows 和两个 macOS 候选。完整模式的故障子工作流 `release-fault.yml` 需要先合入默认分支。
4. 标签构建通过后，使用相同 tag 和原运行的 ID、attempt 选择 `resume-draft` 或 `resume-publish`，可直接使用已验收的包。手动操作的含义如下。
   - `build`：完整构建与验证，不写 Release。
   - `draft`：完整构建与验证，上传草稿。
   - `publish`：完整构建与验证，直接公开发布。
   - `resume-draft` / `resume-publish`：填写原始 release run ID 和 attempt，从原产物恢复上传或发布，不运行原生构建。
5. 发布成功后检查 Releases 的附件、SHA256SUMS.txt 和 Actions 的 publication audit。

安装并登录 GitHub CLI 后，可以用原运行参数继续发布。

```sh
gh workflow run release.yml --repo ice-juice/MultiZen_i18n --ref "$TAG" -f operation=resume-publish -f source_run_id="$RUN_ID" -f source_run_attempt="$ATTEMPT"
```

## 验证与失败恢复

每个首发目标必须通过原有原生产品、安装、数据升级/回退、禁用策略、真实加密存储与清理检查。Windows 读取保留的真实 NSIS 升级原始证据；macOS 读取 DMG/ZIP 安装及 A-B-A-B 应用替换原始证据，并要求在声明的最低 macOS 版本运行。发布阶段重新读取这些证据，不能只填 PASS。

故障子工作流遇到 GitHub 明确的容量错误时，协调作业会核对未分配运行器、没有执行步骤和容量诊断，最多重试三次。每个场景的两个架构作为一组重试。四种场景分两批执行，每批最多使用四台 Mac 子运行器，两个生产作业同时保留原包。应用传输归档只保留 1 天，正常和故障原件保留 14 天，最终候选和发布审计保留 90 天。

优先选择 **Re-run failed jobs**。同一运行内，每个平台使用截止所选轮次的最后一份有效候选。若该平台后来发生失败、缺件、过期或哈希变化，发布器会阻止回退到之前的成功记录。Mac 在双架构正常证明齐备后可复用已完成的专项检查，重跑产生的应用清单必须与原检查逐项相同。若配对证明缺失、协调作业失败或重建字节变化，需要重新执行配对验收。已有草稿时恢复原计划，避免换包。

首版 [v0.4.17](https://github.com/ice-juice/MultiZen_i18n/releases/tag/v0.4.17) 固定使用标签内的旧流程。第四轮 [原生验收](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49596374021/attempts/4) 通过后，发布器在上传首件附件前失败。[恢复发布](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49718418860) 使用原 run `49596374021` 和 attempt `4`，发布了相同计划的全部 11 个附件。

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
