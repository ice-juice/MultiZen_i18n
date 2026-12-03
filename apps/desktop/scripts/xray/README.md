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

该工具不自行升级Node/编译器、不发布、不改系统代理、不修复安装目录。旧的无参数调用将明确失败，统一开发/打包入口需要由集成任务迁移；本M1工具通过不等于现有所有发布命令均已验收。

## 测试

```text
node --test apps/desktop/scripts/xray/tests/assets.test.mjs
```

基础用例验证schema、目标、PE/Mach-O/ELF边界、ZIP路径/重复成员/符号链接/大小、路径逃逸、硬链接、下载错误和legacy回退。真实资产从 M0 已核验缓存 `.xiaojiu/xray-cross-platform/assets/<target>/<官方zip>` 复制到独立测试缓存；设置 `XRAY_TEST_TARGET` 时只测当前目标，缺文件直接失败。未设置时本地发现所有缓存，缺失目标明确skip。

Windows本地验证结果为34项中33通过，1项POSIX权限测试因平台skip；五个平台官方core的静态准备均已执行，Windows真实宿主另完成受控回环SOCKS握手与EOF回收。POSIX原生权限、macOS实际finalize签名验证、POSIX真实宿主和新HTTP入口功能须由原生CI/M2及后续候选验收，不能用本机静态格式解析替代。
