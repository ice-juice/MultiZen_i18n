# Ying-Kai-Liao/jev-browser 验证结果

固定上游：`b407745d1c670e6738118c5e11726916f02bfa5a`，包版本 `jev-browser@0.2.1`。

本目录只含验证工具，不是 MultiZen 产品集成。验证时没有修改上游 `src/` 或 `test/`，没有修改主工作区依赖。普通测试使用假模型；另有一轮经用户授权的真实 Jev 测试，严格使用指定代理和合成数据。

## 执行环境与边界

- Windows；Node `v24.14.0`。
- 实际使用主工作区已有 `playwright-core@1.60.0`，上游声明的是 `playwright@^1.63.0`。
- 浏览器为独立 headless Google Chrome `157.0.8103.79`，每次启动使用 Playwright 自有临时目录，没有连接用户页面或真实账号。
- `preload.mjs` 只把上游的 `playwright` 包导入映射到指定运行时，`runtime-bridge.mjs` 为未指定 channel/executable 的启动提供测试浏览器路径。属于依赖／启动适配，不修改页面提取、决策和执行算法。
- 普通测试清除继承的模型凭据，并禁止非 loopback `fetch`。上游原始源码及额外下载文件均来自固定 commit。
- 实际 MultiZen、CloakBrowser、Camoufox、Electron 打包和 DSH 集成由主验证组独立验证；本目录结果不能代替这些验收。

## 已运行的上游测试

7 个原始测试文件，**103/103 通过**，0 失败，0 跳过，约 48.3 秒：

`browser-option`、`cost`、`page`、`prune`、`scroll`、`viewport`、`webmcp`。

覆盖标签与无障碍名、透明样式输入控件、iframe、开放 shadow DOM、页面差异、过期元素、遮挡、对话框、滚动、截图前的 viewport 行为、页面工具等。

并非运行了全部上游测试。`profile`、真实 API MCP e2e、凭据子进程测试不在这 103 项中；没有声称上游 npm 包可原样安装在现有 Electron 应用中。

证据：[上游测试结果](evidence/upstream-tests.json)。完整 TAP 留在本次运行缓存中。

## 针对性探针：15 项行为得到验证

“验证通过”表示预期行为或缺口被复现，不表示全部行为适合原样采用。

| 观察 | 实测结果 | 处理建议 |
| --- | --- | --- |
| 无密钥快照与直接操作 | 中文填充、查询点击成功，模型请求 0 次 | 保留普通观察和直接动作能力 |
| 已配置密钥但只调用普通动作 | 填充成功，新增模型请求仍为 0 | 配置 key 不应改变普通工具语义；按环境开关仍需宿主实现 |
| 无密钥 `browser_do` | 抛出 `No API key`，没有普通交接状态；后续直接操作仍可用 | 外层加入策略路由和 `needs_host` |
| `goal + values` 内部执行 | 单次 `do` 完成填充、点击两动作，3 次本地假 API 请求；同请求包含动作／目标／完成等问题 | 保留有界子任务和并行问题 |
| `launch({browser})` 复用 | 新建 context，未继承原 context Cookie；viewport 变成 1280×800 | 必须新增真正借用 Page/context 的入口 |
| 构造器注入现有 context | `close()` 关闭注入 context，浏览器进程仍在 | 不采用原关闭语义，单独管理 context 所有权 |
| 同 context 新建无关 tab | 新 tab 自动成为当前执行页 | 改为任务绑定 tab，不能隐式切换 |
| API 503 | 3 次尝试、约 2437ms 后抛错，无页面动作 | 有限重试可参考，需总预算与普通交接 |
| API 401／畸形响应 | 没有浏览器动作，抛错 | 保留动作前检查，统一返回原因和交接 |
| 传入已取消 AbortSignal | 原 `do` 不消费该选项，仍执行并返回 done | 不能当作已有取消能力，必须实现 |
| 同 session 两个 `do` | 观察到 2 个并发模型请求及共享页面写入 | 必须增加统一环境写锁 |
| 低目标置信度 | 返回 `ambiguous`，0 点击 | 保留歧义交接 |
| 假模型错误宣告 done | 返回 done，但独立检查仍是“尚未查询” | done 只能是停止信号，必须独立验证 |
| 默认静默等待和展示 | 静默等待实测 440/427/427ms；highlight 960ms | 取消默认展示停顿，采用目标状态等待 |
| 进程内轮换凭据 | `credentials()` 继续返回缓存旧值 | 改成显式注入和凭据 revision |

证据：[针对性探针结果](evidence/probe-results.json)。假 API 仅在 loopback 接收合成页面状态，共 18 次请求；真实 Jev 请求 0 次。

## 经授权的真实 Jev 测试

模型固定 `jev-1.14.0`。所有 TypeSafe 请求使用 `HttpsProxyAgent` 强制通过 `http://127.0.0.1:10808`，实测每次 socket peer 均为 `127.0.0.1:10808`。不允许失败后直连、跟随重定向或切换供应商。

上游源码不变，`src/jev.mjs` 请求本地转发器；转发器从用户指定凭据文件在内存读取 key，添加认证后经代理请求固定官方 endpoint。凭据、认证头和原始错误正文不进入输出。此转发适配验证接口可用性，不是未来生产网络层。

一次小校验和 4 个合成任务均成功，共 **11 次真实请求**，**20018 输入 token、2795 输出 token**。请求耗时范围 479–687ms，中位数 584ms；没有额外文字模型请求。

| 合成任务 | 请求数 | 子任务耗时 | 独立验证 |
| --- | --- | --- | --- |
| 中文订单号填充＋点击查询 | 3 | 2547ms | 精确结果文字，点击次数恰好 1 |
| 勾选待处理，保持归档未勾选 | 2 | 1232ms | 两个 checkbox 状态均符合预期 |
| 原生下拉选择“已完成” | 2 | 1282ms | 实际 selected value 正确 |
| iframe 内备注填写 | 3 | 1887ms | 子 frame 实际输入值正确 |

时间从 `do` 开始到独立结果核查结束；浏览器启动、初次页面打开和请求前小校验不计入各任务时间。每种任务只做一次，不能据此声称一般成功率或对 DSH 的提速倍数。

证据：[真实 Jev 结果](evidence/live-probe-results.json)。本轮上限为 30 请求，实际只使用 11 请求，此后没有再发真实请求。

## 保留与排除

可采用的参考：页面表达和紧凑快照、普通直接操作、`goal + values` 子任务、单次请求多问题、模糊目标交接、差异及分组思路。

须改造：生命周期、环境/tab 绑定、普通模式回退、显式凭据、取消、共享写锁、独立完成验证、等待策略。不能把 `new JevBrowser(browser, externalContext, false)` 视为安全的外部 context 借用接口。

不原样采用：默认新 context／固定 viewport、无条件关闭 context、自动切换任何新 tab、进程级凭据缓存、900ms 展示等待。首版不必迁入 WebMCP 页面自注册能力。

仍未验证：真实站点复杂业务、多轮长期稳定性、特定指纹内核、实际 DSH 工具交接、Electron 打包、原 npm 依赖完整安装、真实密钥轮换后的生产行为。

## 复现

从验证 worktree 根目录运行，使用实际 Node 24 可执行文件，避免依赖系统 node shim。环境变量仅传运行时路径，不放密钥。

```powershell
$env:JEV_VALIDATION_DEPENDENCIES='<主工作区>/apps/desktop/package.json'
$env:JEV_VALIDATION_BROWSER='<测试 Chrome 可执行文件>'
& '<Node 24 可执行文件>' scripts/jev-validation/ying/prepare.mjs
& '<Node 24 可执行文件>' scripts/jev-validation/ying/run-upstream-tests.mjs
& '<Node 24 可执行文件>' scripts/jev-validation/ying/probe.mjs
```

`prepare.mjs` 仅下载固定 commit 的源码到 `.jev-validation/ying/upstream`，不会安装包或执行安装脚本。结果写入 `.jev-validation/ying/`；本目录 `evidence/` 保存此次已完成运行的副本。

真实验证会消耗 Jev API 额度，仅在获得授权、指定代理正在运行时执行：

```powershell
& '<Node 24 可执行文件>' scripts/jev-validation/ying/live-probe.mjs --credentials '<明确指定的凭据文件>'
```

支持凭据文件的 `api_key=...` 或 `api_key: ...` 写法；不会输出它的内容。脚本只访问固定 TypeSafe endpoint、硬限制 30 请求，并且只操作自建合成页面。
