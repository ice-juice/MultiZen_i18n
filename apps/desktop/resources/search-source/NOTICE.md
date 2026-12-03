# MultiZen Camoufox 搜索资源修改说明

本功能针对 Windows x64 的 Camoufox `152.0.4-beta.30` 创建独立派生候选。原始下载包与原安装目录保持不变；派生候选具有自己的完整文件清单、摘要和身份，不能冒充原版上游文件。

上游项目：<https://github.com/daijro/camoufox>。
精确上游发布：<https://github.com/daijro/camoufox/releases/tag/v152.0.4-beta.30>。
Mozilla Public License 2.0：<https://www.mozilla.org/MPL/2.0/>。

修改的 Mozilla 源模块位于原包及派生包的 `omni.ja` 内：

- `moz-src/toolkit/components/search/SearchEngineSelector.sys.mjs`
- `moz-src/toolkit/components/search/SearchService.sys.mjs`

这两个模块使用 MPL-2.0，原始许可文件头保留。派生包继续包含 `chrome/toolkit/content/global/license.html`；可以用 ZIP 工具只读提取 `omni.ja` 内的完整修改后源代码与许可页。此说明介绍实际来源、修改和可复现材料，不代表全面法律审查。

搜索修改的内容：将旧格式默认搜索配置替换为 Google、Bing、DuckDuckGo 的完整本地配置，关闭搜索配置的远程覆盖；添加按环境接收请求和原生读回确认的钩子，并在任何设置操作前核对本次启动 nonce。另仅移除 `distribution/policies.json` 中冲突的 `SearchEngines` 项，保留其他策略。生产路径不启用 Marionette 或额外远程搜索控制入口。

补丁标识为 `152.0.4-beta.30-multizen-search-v1`。随包的 `camoufoxSearchPatch.ts` 提供完整转换函数、原始资源与模块的固定 SHA-256、原生钩子及配方哈希算法；`search.ts` 提供实际使用的三种提供者与固定 HTTPS 查询模板。`adm-zip` 用于读取和生成 ZIP 资源，其 MIT 许可随 `node_modules/adm-zip/LICENSE` 提供。

在 MultiZen 对应源码版本中，复现入口为 `scripts/search-engine-p0/camoufox-candidate-run.mjs`，原始资源检查入口为 `scripts/search-engine-p0/inspect-camoufox.py`。输入必须为上述精确发布且匹配固定摘要的已验证原包。生成过程校验原始完整文件集合，在独立目录应用上述变换，再验证派生文件；不会原地覆盖上游安装。源码路径均相对于项目根目录。

每个派生候选内的 `multizen-search-candidate.json` 记录原始与派生文件 SHA-256、修改后模块 SHA-256 和 `recipeHash`。`candidateId` 由补丁标识、配方与完整派生清单计算；环境中的 `multizen-search-adoption.json` 固定该身份及 manifest SHA-256。修改配方或输入会形成不同候选，必须重新验证；上述版本标识本身不能代替摘要校验。
