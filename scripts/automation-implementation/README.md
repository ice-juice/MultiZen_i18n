# Optional Jev automation implementation

Branch: `feat/optional-jev-automation`. Starting product baseline: `cfd942b`; upstream validation: `fb012ca`.

The implementation follows the local V2 development, contract and acceptance plans. The original workspace contains unrelated changes and is not modified by this worktree.

## Required outcome

- Playwright + MultiZen works independently of Jev on both engines.
- Per-profile Jev is off by default; missing credentials never disable ordinary automation.
- Jev uses MultiZen application networking, with no separate proxy configuration.
- Factory rules are protected by code and a read-only source; user rules are appended from a separate document opened in an external editor selected by the user. No built-in editor.
- Host-owned jobs survive normal stateless HTTP responses; cancellation, deduplication and unknown-effect reconciliation prevent automatic replay.
- DSH, real-engine, model, migration, packaging and performance evidence is reported within its actual scope.

## Progress convention

`progress.json` is the task ledger. A task becomes `passed` only when its listed implementation scope and relevant checks pass. A module test passing does not imply end-to-end or release acceptance. Partial evidence is recorded without marking the task complete. The parent agent updates this ledger after reviewing each subagent result.

The latest local plan lists D00-D11 and T01-T58. Tests run only in isolated browser/data directories, and credentials and raw user data must not enter this directory.

## 使用方式

1. 普通模式可直接使用 `browser_snapshot`、`browser_action`、`browser_batch` 和原有 MultiZen 工具，无需 Jev 密钥。
2. 需要 Jev 时，在“设置 → Jev 加速”保存密钥，再在具体环境的“自动化”页启用。保存全局密钥不会开启任何环境，MCP 也不能替用户开启。
3. Jev 请求和连接测试均跟随“程序代理”。没有另一套 Jev 代理设置。
4. 个性化规则通过“使用系统默认应用”或“选择其他应用”打开固定 Markdown 文件。可以使用 Markdown 编辑器或记事本；保存后加载到新任务。出厂规则只读，必要约束还会在执行代码中检查。
5. `browser_run` 负责有界子任务。收到 `needs_host` 后，从同一页面的新快照继续使用普通工具；`outcome_unknown` 必须先观察和核查，不能重放原操作。

DSH 原生 HTTP MCP 配置示例及已验证边界见 [dsh/README.md](dsh/README.md)。用户选择跳过真实 DSH 主模型验收，因此本次不报告 DSH 端到端加速倍数。

## 当前验证入口

- [acceptance-summary.json](acceptance-summary.json)：交付摘要；实现完成，可评审，正式发布验收仍有明确待测项。
- [progress.json](progress.json)：逐任务进度及每次有效验证范围。
- [live-integration/README.md](live-integration/README.md)：当前候选的真实双内核、模型结果、规则偏好对照及完整历史失败记录。
- [network/README.md](network/README.md)：实际 Electron HTTPS/CONNECT 与程序代理验证边界。
- [ui-evidence/results.json](ui-evidence/results.json)：实际 unpacked 程序、renderer/preload/main IPC、独立数据目录、已安装基线 0.4.2 的回退再升级检查。
- [package-artifact.json](package-artifact.json)：本地测试包位置及哈希。未安装、未发布；打包在复制的依赖中准备 Electron 原生模块，不修改工作区的 Node 测试二进制。
- [execution-evidence/formal-adapters.json](execution-evidence/formal-adapters.json)：正式双内核 adapter 的早期 16 项隔离验证；后续当前候选的完整宿主链路结果见 live-integration，不能将此报告理解为所有最新代码的单独重跑。

最新自动检查：新增自动化 **238/238**、既有回归 **277/277**、全工作区类型检查、生产构建及 **3 种语言/799 个键**检查通过。实际 Electron 网络夹具 **8/8**，当前 unpacked UI 和回退检查 **8/8**。具体源码哈希和范围以对应 JSON 为准。

当前同一冻结生产候选的双内核真实 Jev 任务 **12/12** 通过：两内核各自覆盖填写、复选框、原生下拉、跨源 iframe、默认简洁报告和用户规则优先详细报告。每项均独立检查 DOM 结果，生产源码哈希与当前工作区逐项匹配。完整历史合计 67 次真实请求，包含之前的失败与诊断；12/12 只描述这组最终合成验收，不覆盖历史失败或未测站点。

此次修复了两个实际边界：旧快照分页不会刷新未知结果核查所需的观察时间；Windows 下遮蔽的 Chromium 窗口使用 Playwright 同样的 `--disable-backgrounding-occluded-windows` 参数，保留原生可操作性检查。后者只针对被其他窗口遮蔽的状态，不承诺真正最小化的窗口或后台标签页继续渲染，可能增加遮蔽窗口的资源使用。

## 复现

工作区测试使用 Node 22，并确保 SQLite 原生模块与该 Node ABI 匹配。在 `apps/desktop` 中运行：

```powershell
node node_modules/vitest/vitest.mjs run --config vitest.automation.config.ts
node scripts/test-network.mjs
node scripts/check-i18n.mjs
node node_modules/electron-vite/bin/electron-vite.js build
```

在项目根目录运行 `yarn typecheck`；测试包使用 `node scripts/automation-implementation/package-stage.mjs`。可传 `--reuse-stage <本工作区已有测试stage>` 复用复制目录，原生模块仍只在该副本内准备。运行 `node scripts/automation-implementation/ui-acceptance.mjs --previous-executable <已安装基线程序>` 进行独立数据回退验证。

需要 Windows x64 安装包时，构建后运行 `node scripts/automation-implementation/package-stage.mjs --installer`。它在独立复制目录中正常生成 NSIS 安装包和 `app-update.yml`，校验更新源为 `ice-juice/MultiZen_i18n`，始终使用 `--publish never`。生成安装包不会自动安装或启动应用。

真实模型运行必须使用 live-integration 说明中的固定候选、显式凭据路径、硬请求账本和 fake 前置检查。不能重置已用额度或把失败/普通接管算作 Jev 内部成功。

## 发布边界

这是一份实现与验证交付，不是完整正式发布验收。以下仍需后续验收，不由模块测试或合成成功率代替：

- 真正执行 Windows 安装程序，以及安装包内启动真实浏览器完成普通任务；当前包测试跳过引擎 bootstrap，仅注入界面就绪事件。
- Windows 原生“打开方式”的选择、取消和实际编辑器打开；当前验证覆盖适配器、原生签名编译与固定文档的真实 IPC，系统 shell 打开由测试观察器替代。
- 系统代理实际出站、真实 Xray 守护进程组合，以及派发窗口强杀/在途退出/引擎崩溃的完整实机场景。当前故障验证包含明确的端口替身；真实网络夹具未更改系统代理。
- 空规则、典型规则、接近 16 KiB 文档的实际开销对照。当前结果不代表全网站泛化准确率或性能收益。

回退测试中的未决动作由生产 Journal 写入隔离数据库，再验证实际基线程序读写与重启恢复后的保留；它不等价于真实浏览器派发中的强杀测试。所有已安装应用、原环境、浏览器会话和原工作区的未提交发布改动均保留。
