# M0 官方资产与 macOS 签名验证

本目录仅交付 M0 探针和证据，不修改生产 manifest 或打包配置。完整输出在 `scripts/xray-cross-platform/evidence/m0/assets-signing/`，下载与签名实验副本在 `.xiaojiu/xray-cross-platform/assets/`，二进制不进入 Git。

## 当前证据

- 五个平台的 Xray 26.11.9 官方 zip、`.dgst` 已实时读取。官方 SHA2-256、GitHub Release API digest 与实际 zip 摘要一致；精确提取 `xray` / `xray.exe`，分别计算原始二进制摘要并检查格式与架构。
- Windows x64 原始可执行摘要与既有生产 manifest 一致。两个 macOS 资产为 thin Mach-O 64，`LC_BUILD_VERSION` 的最低系统为 **13.0.0**，SDK 为 **26.2.0**；这仅证明 core 的头部要求，不是完整应用兼容验收。
- Linux 两个资产为 ELF64 静态可执行文件，无 PT_INTERP 和 PT_DYNAMIC。它们不提供整个 Electron/浏览器应用的 glibc 下限证据。
- 五个平台 Go build info 均为 `go1.27.3`。GitHub 发布为 `immutable: false`；标签解析后的源码提交为 `676eaf66f8f05d4d558ee7a74b4736623d3feeb9`，候选清单保存不可歧义的 commit 链接。
- 本地 builder 25.1.8 源码审计通过：存在 `mac.sign` 自定义签名函数，`afterSign` 在完整签名后、且仅 didSign 为真时调用。`identity: null` 会在调用自定义签名之前返回。没有找到可把 `identity: "-"` 单独视为已完成 ad-hoc 签名的依据。
- 本地离线脚本检查覆盖 3 个脚本语法及 17 项真实资产格式/截断/错误 magic/错架构检查。
- 当前 Windows 产生的 `macos-signing-probe.json` 为 **NOT_RUN**，不作为原生 macOS 签名成功证据。原生 runner 执行时采用独立带平台名的报告文件。

## 复跑资产验证

从项目根目录运行。只使用 Python 3 标准库和无认证的公开 HTTPS 请求，不读取用户令牌：

```sh
python3 scripts/xray-cross-platform/m0/assets-signing/verify_assets.py
python3 scripts/xray-cross-platform/m0/assets-signing/check_scripts.py
```

CI 可按目标只获取一个平台，避免下载其他平台资产：

```sh
python3 scripts/xray-cross-platform/m0/assets-signing/verify_assets.py --platform darwin-arm64
```

可重复指定 `--platform`。缓存命中仍核对摘要；普通执行不会变更生产清单。该工具属于资产入库审计，输出是候选锁定清单；后续生产构建必须读取已审核的固定摘要，不能每次在线取得摘要后自动覆盖源 manifest。

## macOS 原生签名顺序实验

依赖 macOS 原生 Python 3、`/usr/bin/codesign`、Xcode Command Line Tools 的 `xcrun` / `clang`。不需要 Developer ID，不发布产物，不修改用户应用或系统签名设置。ARM64 命令如下，Intel 将两处 `darwin-arm64` 换为 `darwin-x64`：

```sh
python3 scripts/xray-cross-platform/m0/assets-signing/verify_assets.py --platform darwin-arm64
python3 scripts/xray-cross-platform/m0/assets-signing/macos_signing_probe.py \
  --core .xiaojiu/xray-cross-platform/assets/darwin-arm64/xray \
  --output scripts/xray-cross-platform/evidence/m0/assets-signing/macos-signing-probe-darwin-arm64.json
```

实验创建独立最小 `.app`，编译无行为的 app/host 夹具，复制已校验的真实 core。实际顺序是：

1. 单独签名 core 和 host，验证签名并记录修改前后摘要。
2. 生成最终摘要清单，再签整个最小 app；验证封印及内层摘要保持一致，执行实际 core 的 `version`。
3. 修改 runtime manifest，要求外层封印验证失败；恢复原字节后要求恢复通过。
4. 再次签 core，要求 runtime 摘要过时且 app 封印失效。
5. 重算清单、重签外层 app，要求恢复一致。

成功状态是 `PASS_NATIVE_FIXTURE`，失败为 `FAIL`，非 macOS 为 `NOT_RUN` / 退出码 2。这不是 Electron 完整包、Gatekeeper、公证、双浏览器或最低系统版本验收。

### CI 中发现的 SDK 选择缺口

[M0 CI 第二轮](https://github.com/ice-juice/MultiZen_i18n/actions/runs/46987234433) 的 Intel macOS 签名夹具在编译阶段失败：`ld: library 'System' not found`。原因是探针使用最小环境启动从 xcrun 找到的 raw clang，没有把所选 macOS SDK 显式传给编译器。

已修正为通过同一个 `/usr/bin/xcrun --sdk macosx` 选择 clang 和 `--show-sdk-path`，编译时传入 `-isysroot <sdk>`，并在报告记录编译器、SDK 和环境键。保留 `PATH/TMPDIR` 的显式环境白名单，没有透传全量 CI 环境或密钥。该修正仅完成本地语法/静态检查，原生结果以修正后的下一轮 CI 为准，不能将前次失败改写为通过。

## M0 对实施方案的优化建议

1. 保持 builder 25.1.8 可先采用 `mac.sign` 自定义回调，无需为 ad-hoc 能力立即升级工具链。回调接收 `(opts, packager)`，由它统一负责内层最终签名、runtime 清单、外层 app 封印；`afterSign` 仅做只读检查。原生实验通过后，还须在真实 Electron helper/framework 结构上验证 entitlement 与签名顺序。
2. 明确不把 `identity` 配为 null 来启用上述自定义回调；配置来源与回调中的明确签名模式分离，禁止从缺身份意外降级为“签名成功”。
3. 入库清单使用已验证 archive/core 摘要和解析后的源码 commit。macOS 最终签名摘要另写 runtime manifest，不能复用上游原始可执行摘要。
4. macOS 13 是本 core 的最低版本约束线索；完整产品支持下限仍取 Electron、两个浏览器及原生模块的交集并验收。
5. Linux 静态 core 可用于当前 WSL/musl 的监管探针，不能据此关闭 glibc 桌面与密钥服务验收项。
6. 构建 Node 22.23.5 的 PATH shim 初始缺安装，工具链实际可用性由平台验收工作包记录；不得仅因 `.nvmdrc` 存在就认定已运行该版本。

本目录没有生产功能变更、系统工具安装、提交或推送。
