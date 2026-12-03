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
