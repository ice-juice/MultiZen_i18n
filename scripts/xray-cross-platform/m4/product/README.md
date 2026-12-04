# M4/M5 产品与组件验收入口

三个入口分别报告实际验收对象，不能互相代替。

## 真实应用包、IPC/UI 与双浏览器

```sh
node apps/desktop/scripts/test-network-app.mjs --executable <unpacked-product> --output <evidence>/product.json --xray --engines-directory <owned-engine-cache>
node apps/desktop/scripts/test-network-app.mjs --executable <unpacked-product> --output <evidence>/shared.json --xray --shared-matrix --reuse-engines <previous-owned-run-uuid>
```

Windows/Linux 传 unpacked 目录内主程序；macOS 可传 `.app` 或其中的 `Contents/MacOS/<name>`。脚本按平台定位真正的 Resources/resources、app.asar 与 schema2 Xray 目录，以生产 verifier 校验 core/host，并让测试服务端使用同包 core。Linux AppImage 需要构建方先提供可验证的 unpacked 产物；此入口不临时运行未知提取参数。

每次测试创建独立 userData，校验实际产品的 userData/sessionData 路径，使用真实生产 IPC，不替换私有 IPC handler。常规矩阵运行 Chromium/Camoufox 的 HTTP、HTTPS、WS、WSS、直接/单代理/程序路由/Xray/双跳、路由变更、停止与重启及失败关闭。shared-matrix 实际启动 3 个 Xray 实例和 6 个浏览器环境，验证独立出口、使用中保护、关闭一个不影响其他环境、零消费者继续保持启用。

报告绑定主程序、app.asar、runtime manifest、core/host 摘要和审阅源码快照；检查的是这些包内文件的实际行为，安装/卸载另属其他入口。进程收尾以保存的原始 PID/启动身份和实际端口复核，未知身份不能算通过。Windows Playwright 的 cmd 包装进程和真实应用主进程分别记录，只查询该任务包装进程的直接子进程。

## 引擎缓存所有权

`--engines-directory` 必须是本任务目录或当前仓库的 `release/network-acceptance` 中、带 `engine-cache.json` 的缓存。缓存记录包含任务、平台、验证来源和每个文件 SHA256/内部相对符号链接。复制前后都完整比对；只复制 Chromium/Camoufox 引擎目录，不复制用户数据库、浏览器 profile 或应用 settings。`--reuse-engines` 也进行同样检查并复制，避免共享 junction 上的 CA policy 被另一轮改写。

原生 CI 可从空目录使用显式 system 网络路由下载：

```sh
node scripts/xray-cross-platform/m4/product/prepare-engines.mjs --electron <private-electron> --cache-directory <new-owned-cache> --output <evidence>/engines.json
```

此工具调用当前生产 Bootstrap 的下载/校验路径，不读取用户 APPDATA settings 或代理凭据，不改变全局依赖。`import-engine-cache.mjs` 仅用于显式授权的历史已验证缓存：Chromium 精确版本的官方 SHA256SUMS 必须匹配缓存 receipt；Camoufox 的历史 verified-download receipt、版本 pin 必须一致，随后重新记录当前副本摘要。它保留“历史已验证提取 + 当前副本”这一边界，不声称重新验证了未保留的上游 archive。

## 私有真实 Electron 组件

```sh
node apps/desktop/scripts/test-network-store-electron.mjs --electron <private-electron> --sqlite-module <private-electron-abi-sqlite> --output <evidence>/store.json
node apps/desktop/scripts/test-network-store-electron.mjs --xray-network --electron <private-electron> --sqlite-module <private-electron-abi-sqlite> --runtime-directory <prepared-schema2-runtime> --output <evidence>/app-network.json
```

前者复验真实 SQLite 迁移、OS 加密、导入导出与持久化。后者运行真实 Electron safeStorage/SQLite、生产 Xray runtime/adapter、AppNetwork 流式租约、下载 redirect/Range/SHA256、原生 electron-updater 元数据检查、取消和失败释放。Linux basic_text 被拒绝；Linux CI 需要已经准备好的安全 sandbox/secret-service 会话，不使用 no-sandbox 或明文替代。

组件入口独立注入准备好的 Electron ABI SQLite 模块，不重编译产品工作区依赖。它执行源码 fixture，不执行主产品 app.asar，报告明确为 `PASS_ELECTRON_XRAY_COMPONENT` 或 `PASS_ELECTRON_NETWORK_STORE`。updater 使用公开的 forceDevUpdateConfig 检查受控元数据，禁止自动下载和退出安装，不将此结果写成已完成自动更新安装。

Xray 组件记录本次 fixture peers 和生产客户端所有角色的启动身份；超时回收也只对仍匹配该身份的本次进程操作。正常通过要求 child exit0、所有检查通过、真实 safeStorage/SQLite 可用、所有角色停止且无 cleanupErrors。报告不包含节点 UUID、私钥或原始 core 日志。

## Firefox 进程身份观测

Firefox 的生产接口明确返回 `pid: 0`，表示接口没有稳定的子进程 PID。`browser-identity.mjs` 在启动前后仅查看已保存身份的应用主进程的直接子进程，匹配本轮引擎副本的精确路径和 receipt SHA256，必须找到唯一新增 PID/启动身份。Windows 使用按 ParentProcessId 限定的 CIM；Linux/macOS 使用只读 `process-observer.c`，分别读取 `/proc` 和 libproc。此 helper 不发送信号、不按名称全局枚举；原产品 host inspect 独立确认启动身份。POSIX 报告记录编译选项、工具链版本和 helper 摘要。

`browser-identity-smoke.mjs` 仅用于复验该观测逻辑，可在先前任务拥有的 disposable run 中启动一个直连 Camoufox、关闭并检查 PID 消失。它不复制大引擎目录，不代替完整产品矩阵。普通矩阵继续完整校验缓存并绑定新 helper 源码摘要；`applicationExecutable` 记录经主进程 `process.execPath` 核验的仓库相对路径。

## 真实应用包的就绪后故障

```sh
node scripts/xray-cross-platform/m4/product/faults.mjs --executable <unpacked-product> --output <evidence>/faults.json
```

可使用 `--cases core-crash,host-kill,app-kill-restore` 进行针对性诊断。默认还包含正常关闭，macOS 加入 guardian-kill。脚本使用全新的 userData，跳过浏览器下载，不复制引擎、不修改 app.asar、生产 IPC 或包内资源。通过公开 renderer IPC 保存受控 VLESS 节点并启用受测实例和健康实例，从实例 IPC 的 core PID 向上验证 host 和应用父链；macOS guardian 必须是 host 的唯一额外直接子进程，并匹配 host 文件路径。

发送故障信号前复核 PID、启动身份、父链和实际 executable 路径。从信号发出时起同一 5 秒预算内，要求旧角色停止、旧端口可独占绑定、已有载荷连接关闭。core/host/guardian 故障后，健康实例的 generation 和 port 保持不变且传输真实 16 KiB 数据；受测实例报告 `XRAY_CRASHED`，使用生产 `restart` 恢复新 generation。应用强杀后两实例均应回收，重新启动同一隔离 userData 后恢复启用意图和新 generation。每案复验独立 TCP sentinel 和独立官方 core 测试服务仍存活且能传输数据，防止按名称误杀。

这里覆盖 ready 后的真实产品故障。prepared、配置发送和 core exec 窗口由 M2 原生协议测试覆盖。浏览器页面/下载失败、系统级安装和签名验证不能由此入口推断。

## 后续负面包矩阵提案（尚未实施）

每案需要独立任务包副本、独立 userData 和 mutation receipt，保留原/新文件摘要、权限、路径及唯一受控变更。基准包先通过同一入口，再以真实 IPC 触发预检和启用，检查稳定错误码、未产生运行实例/入口、原进程回收和独立 sentinel 存活。

- Manifest 缺失、schema 错误、平台不匹配、core/host 哈希不匹配：应拒绝启动，并明确区分失败原因。
- POSIX core/host 去执行位、资源路径符号链接逃逸：应拒绝启动。不得修改原发布包。
- Windows 空格/中文路径、macOS 安装副本路径、Linux 空格路径：属于正向可用性用例，应能启动并回收。
- macOS quarantine、签名、Gatekeeper 需要原生签名候选的单独矩阵。对副本的任何资源修改会改变签名状态，不得把这个人为结果当成原发布包的系统拒绝证据。
