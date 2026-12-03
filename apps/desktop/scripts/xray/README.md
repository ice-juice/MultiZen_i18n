# Xray 资产准备与验收

构建工具使用 Node 22.23.5；运行时共享规则为标准 ESM，可由 Electron 内嵌 Node 20.18.3 使用。构建仅读取 `resources/xray/manifest.json` 中已评审的固定 URL、zip/core 摘要，不从在线 `.dgst` 自动刷新信任基线。

从项目根目录执行，目标必须明确。stage 格式为 `apps/desktop/release/xray-staging/<runId>/<target>`，runId 只含字母、数字、下划线或连字符；每次新建，不覆盖已存在stage。

```text
node apps/desktop/scripts/prepare-xray.mjs prepare --target win32-x64 --stage apps/desktop/release/xray-staging/build-001/win32-x64
node apps/desktop/scripts/prepare-xray.mjs finalize --stage apps/desktop/release/xray-staging/build-001/win32-x64 --host-protocol 1 --entry-protocol socks5
node apps/desktop/scripts/prepare-xray.mjs verify --directory apps/desktop/release/xray-staging/build-001/win32-x64/package/xray --target win32-x64
```

`prepare` 生成受限解压的官方core、准备回执、源清单快照、LICENSE/NOTICE。Windows x64原生运行时还编译真实C#宿主；跨平台静态准备可显式加 `--assets-only`。POSIX不创建占位宿主。`--offline` 仅接受命中且重新核验的缓存；内容缓存按version/target/archive摘要隔离，缓存损坏直接失败。

`finalize` 需要真实宿主，可用 `--host <本工作区构建出的宿主>` 提供。Windows契约为协议1/socks5，POSIX为协议2/http；明确的入口和协议版本不等于功能验收。没有宿主、错架构或不匹配组合都不会产出有效runtime清单。上游原始core摘要与最终core摘要分开保存。

macOS必须在原生系统对**实际包目录中已经签完的**core和host调用finalize，设置 `--signing-mode ad-hoc`；它执行两文件的 `codesign --verify --strict` 并检查ad-hoc标记，再记录最终字节摘要。`developer-id` finalize当前明确返回 `XRAY_SIGNING_MODE_UNSUPPORTED`，因为证书显示名不证明Apple信任链；Developer ID属于后续独立增强，须补真实信任链及证书验收后启用。runtime schema中的该枚举保留作将来描述字段，不代表当前finalizer支持，也不能作为已验证签名身份。

完整内层复制/签名→finalize→外层app签封由统一打包流程负责，finalize不自行重签，也不证明任意另签二进制与上游功能代码等价。`afterSign`只能只读verify，不能在外层封印后改清单。

`verify` 核对runtime契约、文件真实路径/权限、格式、摘要和完整包内白名单。仅 `--allow-legacy-windows` 且win32-x64且v2清单不存在时才读取旧manifest/host-integrity；存在但损坏的v2绝不回退。构建侧verify限定本工作区目录；安装应用由主进程 `XrayAssetVerifier` 读取应用资源目录。

该工具不自行升级Node/编译器、不发布、不改系统代理、不修复安装目录。旧的无参数调用仍明确失败。统一开发/打包入口已接入下面的流程；脚本接入不等于所有平台的产品验收已通过。

## 开发与统一打包入口

从项目根目录可直接准备原生运行资源：

```text
node apps/desktop/scripts/prepare-xray.mjs runtime --target win32-x64 --stage apps/desktop/release/xray-staging/dev-001/win32-x64 --offline
```

`runtime` 先执行M1准备，再编译当前目标的真实宿主；macOS对这份stage里的core/host执行ad-hoc签名，最后生成schema2运行清单并核验精确文件集合。返回`VERIFIED_RUNTIME`才可用于运行。可显式传`--source-commit`；不传时记录当前Git HEAD。`--offline`要求缓存已存在且重新核验成功。

桌面`dev`和`preview`脚本已通过`entry.mjs`运行。它们为当前原生平台新建stage，完成上述流程，再只向electron-vite子进程传`MULTIZEN_XRAY_PREPARED_DIRECTORY`。主进程只在开发模式读取并校验此路径；发行应用固定读取自身resources。原有环境值不能替代本次准备目录。

```text
yarn workspace @multizen/desktop dev
yarn workspace @multizen/desktop build:win
yarn workspace @multizen/desktop build:mac:arm64
yarn workspace @multizen/desktop build:mac:x64
yarn workspace @multizen/desktop build:linux
yarn workspace @multizen/desktop build:linux:arm64
```

命名的架构入口传明确目标；`build`或`build:mac`里的`native`是显式选择当前架构，Mac别名还检查运行OS必须是macOS。跨目标会拒绝，不能仅准备另一个平台的文件后声称完成原生打包。默认`--publish never`；已有`:publish`入口保留显式发布语义，验证任务不调用它们。

普通打包先构建应用，再将out、去除workspace依赖的package.json和依赖树复制到本次任务的独立appDir。Windows复制使用`robocopy /E /XJ /MT:16`，排除workspace包和命令链接。原生模块仍使用锁定版本的`@electron/rebuild`公共API，但显式令`buildPath`和`projectRootPath`都等于本次appDir，并提供`onlyModules`；electron-builder自动重建关闭，避免它按祖先锁文件再次扫描原workspace。完整工作树的物理`.node`文件集合和摘要在前后比较，覆盖`packages`，仅排除本次run和输出目录。

`native-rebuild.json`记录目标Electron、预期ABI、实际模块版本、查找根和生成摘要；`workspace-native-before.json`、`workspace-native-after.json`及`workspace-native-guard.json`记录保留结果。任何新增、丢失或变化都会使entry失败。`--skip-build`仅用于已准备好的隔离appDir，拒绝workspace目录、残留workspace依赖或`@multizen`目录，供现有独立automation打包流程复用。

`beforePack`按builder实际platform/arch核对入口目标，新建Xray stage，替换旧资源规则为当前目标的两个可执行文件、`manifest.runtime.json`、LICENSE、NOTICE.txt。Windows/Linux在复制前生成清单，复制后再次核验。builder子进程在加载模块前固定`USE_HARD_LINKS=false`，避免POSIX CI的默认硬链接让stage与包内文件共享inode；单链接运行时门禁保持不变。全部产物使用新的任务输出目录，`package-receipt.json`保留在stage外层，不混入发行资源。

macOS使用固定builder25.1.8的custom `mac.sign`：先最终签Xray两文件，委托现有Electron签名实现处理其余内层并忽略已签Xray；当签名遍历到最外层app时，通过有界同步finalize生成runtime清单，然后才签封app。签名库的既有entitlements选择继续使用。`afterSign`只读执行摘要与`codesign --verify --deep --strict`检查，报告写在app外。未调用根签名回调、重复回调、清单失败或签后字节变化均拒绝完成。

## 打包验收边界

```text
node --test apps/desktop/scripts/xray/tests/packaging.test.mjs
node apps/desktop/scripts/xray/tests/native-packaging-fixture.mjs --target <平台键> --electron-dist <同目标Electron33.4.11目录> --output <项目内报告路径>
node apps/desktop/scripts/xray/tests/product-package-smoke.mjs --target <平台键> --executable <实际MultiZen可执行文件> --output <项目内报告路径>
```

原生fixture使用真实electron-builder和Electron验证包内五文件、启动与宿主身份。Mac另复制一份已验证app，只改变runtime清单的一个空白字节：内层摘要仍匹配，而外层严格签名检查必须失败。原始候选保持不变。它证明打包/签名链路，不代表MultiZen业务验收。

实际产品smoke使用全新userData、关闭自动浏览器下载/更新/遥测，执行真实Xray预检并正常退出；不使用用户配置、公共节点或真实凭据。浏览器路由、VLESS协议、安装/卸载、最低OS与Developer ID/公证各有独立验收，不由该smoke替代。

## 测试

```text
node --test apps/desktop/scripts/xray/tests/assets.test.mjs
```

基础用例验证schema、目标、PE/Mach-O/ELF边界、ZIP路径/重复成员/符号链接/大小、路径逃逸、硬链接、下载错误和legacy回退。真实资产从 M0 已核验缓存 `.xiaojiu/xray-cross-platform/assets/<target>/<官方zip>` 复制到独立测试缓存；设置 `XRAY_TEST_TARGET` 时只测当前目标，缺文件直接失败。未设置时本地发现所有缓存，缺失目标明确skip。

Windows本地验证结果为34项中33通过，1项POSIX权限测试因平台skip；五个平台官方core的静态准备均已执行，Windows真实宿主另完成受控回环SOCKS握手与EOF回收。POSIX原生权限、macOS实际finalize签名验证、POSIX真实宿主和新HTTP入口功能须由原生CI/M2及后续候选验收，不能用本机静态格式解析替代。
