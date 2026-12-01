# jev-ultrafast 上游可复用能力验证

固定来源：[`browser-use/jev-ultrafast@86e0096bf086cc327dccfc365e6cf06af38ac7e6`](https://github.com/browser-use/jev-ultrafast/tree/86e0096bf086cc327dccfc365e6cf06af38ac7e6)。本目录只包含验证脚本与证据，不修改 MultiZen 产品代码，也不携带 Jev 凭据。

## 已执行结果

- 上游原始 `tests/test_agent.py`：**31 / 31 通过**。这些是模型契约与循环控制的离线测试，Jev 回答由上游测试构造。
- 真实隔离 Chrome 页面：**11 / 11 检查通过**，其中 **8 项验证执行／保护机制，3 项是明确确认能力缺口**。不能将这一数字解释为所有浏览器功能都得到支持。
- Windows 默认 GBK 编码：Python **3.12.10** 导入上游 `browser.py` 即失败。`Path.read_text()` 未指定 UTF-8，读取 `snapshot.js` 时触发 `UnicodeDecodeError`。使用 `-X utf8` 后，上述测试通过；上游源文件未修改。
- 源文件清单和 SHA-256：[upstream-manifest.json](upstream-manifest.json)。已复核复制的原始研究文件 hash 未变化；补充下载的 `__init__.py` 和 `examples/flights.py` 同样固定到该 commit。
- 结果摘要与逐项证据：[results.json](results.json)。原始日志保留在执行时的缓存目录 `results/` 下。

运行环境：Windows、Node 24.14.0、Playwright Core 1.60.0、Python 3.12.10、pytest 8.4.2、httpx 0.29.0（含 HTTP/2 依赖）；真实浏览器版本见结果 JSON。便携 Python 来自 python.org，`python.exe` 的 Authenticode 验证为 Valid / Python Software Foundation。没有改变系统 Python 或共享项目依赖。

## 验证边界

`agent.py`、`model.py`、`browser.py`、`snapshot.js` 和上游测试均保持原样。仅将 `browser_harness.admin.ensure_daemon` 与 `browser_harness.helpers.cdp` 的导入替换为测试适配器：

- 离线测试中它们是禁止调用的桩；测试本身通过 monkeypatch 注入行为。
- 真实页面测试中 `cdp` 通过带随机令牌的 loopback HTTP 桥接到 Playwright 的 `CDPSession.send`，执行真正的 CDP 观察和鼠标／键盘操作。
- 上游 `Browser` 对象用 `__new__` 绑定专属测试会话，不执行其全局守护进程启动、默认 viewport 覆盖或标签页创建。
- 只有本测试创建的临时 Chrome 被操作和关闭。页面由内存 HTML 构造，浏览器页面请求被阻断，Python 禁止访问 loopback 之外的地址。
- 没有真实 Jev／文字模型请求、模型准确率测试、付费调用或用户 profile 读取。

因此这里验证的是**可移植的算法及执行机制**。Browser Harness 整包部署、原始 Python CLI 启动路径、MultiZen 指纹内核兼容性和真实 Jev 时延均不在本代理的结果范围内；双引擎兼容性由主验证报告覆盖。

## 筛选结论

| 能力／思路 | 实测结果 | 决策 |
| --- | --- | --- |
| 一次浏览器调用读取可见文字、标签和候选 | 不截屏时恰好一次 `Runtime.evaluate`；中文标签、输入值、checkbox 角色正确，禁用／隐藏元素被排除 | **保留**，作为合并快照的实现参考 |
| WeakMap 真实节点身份 | 相同节点跨快照编号稳定；同标签替换节点获得新身份，旧目标拒绝且没有输入事件 | **保留**，结合宿主环境／frame／document 代次 |
| 作用于对应操作的目标 | 上游离线测试证明操作和所有目标头合并一次模型请求；只校验／消费被选动作对应目标，非法目标拒绝 | **保留**，无需串行先选操作再选目标 |
| 点击前遮挡／禁用／readonly 检查 | 真实页面确认拒绝，并断言输入事件数和实际点击数未增加 | **保留**，两种模式共享该保护 |
| 语义新鲜度 | 表单之外的无关文本更新未阻断目标点击；节点替换会阻断 | **保留但限定范围**，不是任意页面变更安全证明 |
| 原生整段输入 | CDP `Input.insertText` 一次完成中文替换；点击和原生 select 的真实事件已验证 | **保留**，有助于普通模式，不必依赖 Jev |
| select 结果未知时停止 | select 的 change 已真正发生一次，桥接丢弃执行返回；上游停止循环、消费决策且不重放 | **保留**，增加宿主动作账本和显式 `outcome_unknown` |
| 缺 Jev key／文字模型 key | 分别抛 `KeyError`／`ValueError`；底层直接点击仍能工作，但 Agent 没有自动普通模式路由 | **需改造**，Jev 必须放在可选路由之后；文字由 DSH values 提供 |
| 原版候选覆盖 | 可见 300 个按钮只保留 250 个，`omitted_actions=50` | **需改造**，增加局部快照／分页筛选，不可截断后静默继续 |
| iframe、开放 shadow DOM、Canvas | fixture 中三类目标均未进入候选 | **不采用为完整快照方案**，普通 Playwright 路径必须补足可支持控件 |
| Python 默认编码 | Windows GBK 下导入失败，`-X utf8` 才通过 | **需修正／移植**，TypeScript 化时显式 UTF-8；不能原样打包 |
| 独立 Python／Browser Harness 常驻运行时 | 此次未运行其守护进程；源码会使用全局连接并覆盖 viewport | **不作为本次生产集成形态**，保持 MultiZen 所有权 |
| 原版 7 秒演示、默认 50/200ms 等待 | 本次没有重复该网站任务或真实模型调用 | **不作为性能承诺**，仅保留条件等待方向 |

没有为“全部功能支持”背书，也没有把原版 `DONE` 等同于独立验证成功。

## 复现

命令中的路径均为占位；使用实际 Node 可执行路径，避免本机版本管理 shim 未配置默认版本的问题。缓存只放在 `.jev-validation/ultrafast/`。

1. 下载固定源文件并校验 SHA-256（已有完整缓存可加 `--cache`）：

```powershell
& <Node可执行文件> scripts/jev-validation/ultrafast/prepare.mjs --output .jev-validation/ultrafast/upstream
```

2. 准备 Python ≥3.12，在独立缓存安装测试依赖；不会安装 Browser Harness 或修改共享环境：

```powershell
& <带pip的Python可执行文件> -m pip install --target .jev-validation/ultrafast/python-deps 'httpx[http2]>=0.28,<1' 'pytest>=8.4,<9'
```

如使用嵌入式 Python，可用另一版本 Python 的 pip 下载这些纯 Python 包到独立 target，再用 3.12 运行验证。应记录实际解析版本，而非把以上范围当作锁文件。

3. 运行上游离线测试：

```powershell
& <Python312可执行文件> -X utf8 -B scripts/jev-validation/ultrafast/offline.py --source .jev-validation/ultrafast/upstream --python-deps .jev-validation/ultrafast/python-deps --output .jev-validation/ultrafast/results
```

4. 运行真实页面验证。`--dependencies` 指向包含 `playwright-core` 的应用目录，`--browser` 指向系统 Chrome；本脚本自建临时浏览器及 context，不连接已有用户页面：

```powershell
& <Node可执行文件> scripts/jev-validation/ultrafast/run-live.mjs --dependencies <依赖所在的apps/desktop目录> --source .jev-validation/ultrafast/upstream --python <Python312可执行文件> --python-deps .jev-validation/ultrafast/python-deps --browser <Chrome可执行文件> --output .jev-validation/ultrafast/results
```

离线和真实测试分别产出 `offline.json`、`live.json`；另有 `browser-metadata.json` 和 `live.log`。移除 Python 的 `-X utf8` 可在本次默认 GBK 环境重现导入失败，失败不能计算为功能测试执行通过。
