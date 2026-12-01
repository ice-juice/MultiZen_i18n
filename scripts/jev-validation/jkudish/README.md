# jkudish/jev-browser 可复用能力验证

验证时间：2026-12-01。固定来源：[`cd425fac72927ac0ca762b8d63b2a1f9b1c236a7`](https://github.com/jkudish/jev-browser/tree/cd425fac72927ac0ca762b8d63b2a1f9b1c236a7)，`@jkudish/jev-browser` 0.8.14，MIT。

## 结论

可以保留**借用外部 Page、显式 transport、有限预算、取消传递、非法回答拒绝和执行轨迹**。不建议把上游完整导航循环原样用于 MultiZen：实际复现了低置信度执行、低概率替代动作、未独立验证即 done、无关标签页抢占、过期语义目标被点击，以及动作结果未知后继续执行六类行为。

共 13 个断言场景全部完成。这里“断言通过”包括成功复现不应采用的行为，**不表示上游通过了 13 项产品验收**。

## 验证边界

- 固定上游的 `library.ts / navigate.ts / lib.ts / password.ts / provider.ts / questions.ts` 经 esbuild 转译运行，未重写导航循环、未给 provider 加 shim。
- 使用真实上游依赖和 `@jkudish/jev-agent-tools` 的真实响应校验；仅注入可控的 fake Jev transport。
- 使用系统 Chrome 的独立 headless 测试进程和新建 context，页面只访问 localhost 合成 fixture；没有接管用户浏览器、MultiZen profile 或登录态。
- Node 24.14.0，Windows；Chrome 157.0.8103.79；调用方 `playwright-core` 1.60.0，原始上游导入 `playwright` 1.65.1，transport 包 0.2.1。
- 所有模型密钥变量在测试子进程中按名称移除，未读取其内容；全局 `fetch` 被拒绝策略替换，本轮外部 fetch 尝试数为 0。
- 不代表真实 Jev 的准确率、推理延迟或收费，也不代表 CloakBrowser／Camoufox／Electron 打包通过。父验证流程负责这部分。
- 未执行整个上游测试套件。运行的是本目录针对本需求的实际浏览器验证脚本。

## 筛选结果

| 检查 | 实测结果 | 筛选 |
| --- | --- | --- |
| J01 普通 Playwright 无模型凭据 | 中文填充和点击成功，模型调用 0 | 保留普通基础能力；本项不声称已实现每环境产品开关 |
| J02 借用页面 | 同一 Page/context、合成 Cookie/localStorage、1111×777 viewport 均保留；调用完成不关闭浏览器；监听清理 | 可采用 |
| J03 无 Jev key 的上游 `navigate` | 提前抛缺密钥错误；页面仍能直接用 Playwright 操作 | 需宿主普通模式路由，不能直接把 `navigate` 当无 key 入口 |
| J04 未完成页面收到模型 done | 上游返回 `done`，目标按钮尚未点击 | 不采用原样成功语义，必须独立验证 |
| J05 低置信度候选 | `confidence=0.01` 且候选分布有效，动作照常执行 | 不采用原样准入规则，需校准后的交接策略 |
| J06 重复无效动作的恢复 | 首次无效点击后，执行概率仅 0.01 的另一按钮 | 不采用自动“试下一个”策略 |
| J07 非候选回答 | 返回 error，实际点击为 0，页面保持可用 | 响应校验可采用 |
| J08 一次成功点击后 provider 503 | 一次动作留在轨迹中，无自动重放；普通填充可继续 | 保留轨迹，需把 generic error 适配成明确交接 |
| J09 外部取消 | AbortSignal 传至假 transport，点击为 0，页面未关闭 | 取消机制可采用；返回状态需从 error 细分 |
| J10 时间预算 | 停滞判断在 deadline 中止，返回 timeout，页面未关闭 | 预算机制可采用 |
| J11 context 出现无关新 tab | 第二轮实际读到无关 tab，并以该 tab 为最终页面 | 不采用 context 全局自动接纳页面，需精确任务归属 |
| J12 原节点被替换且复制 `data-jev-id` | 旧决定点击了文字已变为 Different action 的替代节点 | 不采用只凭可复制属性定位，需文档／节点身份及语义重检 |
| J13 点击成功但响应丢失 | 实际 click 后抛受控 unknown 错误，上游仍进入下一轮，最终同按钮被点两次 | 不采用“所有动作错误都可继续”规则，需 outcome_unknown 停止边界 |

J13 采用明确的故障注入：包装借用页面的 `click`，让真实 click 先成功，然后只抛一次异常来模拟“已派发但响应未知”。其他上游源码不变。J11/J12 的 DOM/tab 变化由假 transport 等待期间注入，以复现决策和执行之间的外部变化。

## 对实施方案的直接影响

1. **不再把整套 `navigate` 当作可直接接入的生产执行器。** Page 借用接口已验证，内部决策／恢复策略仍需替换。
2. **普通模式必须在 provider 构造之前路由。** 没有 key 时让 DSH 调普通工具，不能捕获缺 key 后让同一 Jev 函数重试。
3. **不以数值格式合法代表可执行。** 合法候选、概率校验只是第一层；目标身份、任务边界、风险与实际效果仍由宿主管理。
4. **任务锁与 tab 归属是必需项。** 上游的 Page 注入并不保证任务始终留在那张页面。
5. **未知动作结果必须阻止自动继续。** 把错误分类为“未派发可重试”和“已派发待核查”，不能统一处理。
6. **独立验证必须单独建模。** `done` 只触发结果检查；未检查不得向 DSH 报 verified success。

相关上游源码：[`navigate.ts`](https://github.com/jkudish/jev-browser/blob/cd425fac72927ac0ca762b8d63b2a1f9b1c236a7/src/navigate.ts#L707) 的 Page 借用；同文件 743 附近的新 tab 监听、871 附近的停止判断、887 附近的 next-best 恢复、1070 附近的动作异常处理；[`lib.ts`](https://github.com/jkudish/jev-browser/blob/cd425fac72927ac0ca762b8d63b2a1f9b1c236a7/src/lib.ts#L164) 的属性选择器与替代候选选择。

## 重现

依赖缓存必须放在工作树 `.jev-validation/jkudish/`，不要安装到产品依赖目录。使用可用的实际 Node 可执行文件，避开未配置的版本管理 shim。

```text
<Node> scripts/jev-validation/jkudish/prepare.mjs --npm-cli <npm-cli.js>
<Node> scripts/jev-validation/jkudish/validate.mjs --dependency-workspace <具有已安装桌面依赖的项目根目录> --browser <测试浏览器可执行文件>
```

prepare 从固定 commit 下载最小源码，并在专属目录使用 `npm install --ignore-scripts --omit=dev`，禁止安装时下载 Chromium。原始生产依赖约 26 个包；首次网络下载约 4 分钟，与自动化执行速度无关。

validate 使用项目已有 esbuild 与 playwright-core，将固定上游转译为 ESM。真实浏览器只访问 localhost。每次运行覆盖缓存中的 `report.json`，含源码 SHA-256、运行版本、逐项证据与边界。

本次可审查证据：[evidence.json](evidence.json)；原始运行输出位于 `.jev-validation/jkudish/report.json`。原始依赖锁文件位于其 `upstream/package-lock.json`，本次 SHA-256 为 `f088697be5a2d1d1e8b5096afa4153139d639ac73263e277c6ad5c4216783ccb`。若重新解析依赖范围，必须记录新锁文件，并重新验收，不能沿用旧结论。

本脚本自身不发模型请求；`prepare` 的网络只用于公开源码和 npm 依赖。测试耗时不代表真实模型性能。
