# M1 平台与只读资产校验

状态：已实现平台表及只读 verifier；本机 Windows 针对性测试通过，真实 POSIX 文件权限/符号链接检查等待 M1 原生 CI。未接入 VlessRuntimeService、IPC 或 UI，未实现 POSIX 生产宿主，不代表 M1 全工作包或 M2–M6 已完成。

## 接口

`apps/desktop/src/main/xray/XrayPlatform.ts`：

- `resolveXrayPlatform({platform, arch})` 只接受五个冻结组合，返回固定内核/宿主文件名、入口协议和宿主协议版本。Windows x64 为 `xray.exe / XrayHost.exe / socks5 / 1`；POSIX 为 `xray / xray-host / http / 2`。
- `xrayPlatformCapabilities(identity, disabledPlatforms)` 是无 I/O 的支持/关闭状态，不表示完整性、系统加密或运行时已就绪。
- `xrayResourceDirectory(options)` 为异步路径解析。打包态仅返回应用 resources/xray，忽略开发目录覆盖；开发态必须由可信主进程传 `preparedDirectory`，验证其位于 `<appPath>/release/xray-staging/<runId>/<platformKey>/package/xray`。缺少准备目录、源资源路径、任意缓存或 symlink/junction 逃逸均拒绝。不读取环境变量或 renderer 提供的执行路径。
- `xrayProcessEnvironment(identity, env)` 只保留 Windows 的 SystemRoot/WINDIR/TEMP/TMP，或 POSIX 的 TMPDIR。不会继承模型密钥、HTTP_PROXY、NODE_OPTIONS 或动态库注入变量。新证书路径等需求必须后续显式评审，不自动透传。

`verifyXrayAssets(directory, identity?)` 返回：

```ts
{
  platformKey, version, corePath, hostPath,
  entryProtocol, hostProtocolVersion,
  manifestSchemaVersion: 1 | 2,
  coreSha256, hostSha256, integrity: true
}
```

默认 identity 为当前进程的 platform/arch；构建/测试可显式提供目标，禁止把主机架构隐式当目标。返回对象冻结；它只代表所读快照检查通过，不能作为之后永不改变的执行授权缓存。

## 单一契约来源

schema、固定文件名/协议组合及 PE/Mach-O/ELF 格式均调用 `src/shared/xray/asset-contract.mjs`，本 verifier 不复制另一套 parser。`parseRuntimeManifest` 要求目标、协议和签名模式一致；Mac 必须有 ad-hoc 或 developer-id 模式，不能用 `none` 冒充。M1 verifier 自身不执行 codesign，也不证明签名主体可信，实际签名与最终包验证仍由后续发行链完成。

清单选择严格使用 lstat：

1. `manifest.runtime.json` 存在时必须读并通过 v2 校验。
2. JSON 错误、权限错误、目录、损坏/悬空符号链接均失败，不读取旧清单作为补救。
3. 只有 `win32-x64` 且 v2 的 lstat 明确返回 ENOENT，才读取旧 manifest.json 和 host-integrity.json。
4. 旧清单读取中或可执行校验后若出现 v2，视为快照变化并拒绝。

## 文件校验与边界

资源根必须是目录且非符号链接，按 realpath 得到可信绝对根。固定文件名的目标必须为单硬链接普通文件，不允许符号链接；清单上限 64 KiB，可执行上限 128 MiB。读取使用 O_NOFOLLOW（平台提供时），检查 lstat 与打开后的 fstat 身份、大小、mtime/ctime、mode、nlink。缓冲区固定为已验证初始长度加 1 字节，发现额外字节立即拒绝，不允许文件在读取中增长来驱动无界分配。读取后再复核；完整组校验结束再次核对各文件及根目录身份，拒绝读取过程中替换或混合代次。

两个可执行文件均检查最终 SHA-256 与共享格式/架构 parser。POSIX 额外要求执行位、X_OK，拒绝 group/other 可写与 setuid/setgid；后者防止 exec 权限转换破坏 M0 的父死亡信号前提。真实 noexec/AppImage/ACL 执行仍需启动和产品验收，X_OK 与位检查不代替实际执行。

文件系统错误映射为稳定错误码，不把机器路径、清单全文或原始子进程信息泄露给页面。新增 I/O 类别有 `XRAY_ASSET_MISSING`、`XRAY_ASSET_PATH_INVALID`、`XRAY_ASSET_SIZE_INVALID`、`XRAY_ASSET_CHANGED`、`XRAY_ASSET_ACCESS_DENIED`、`XRAY_ASSET_READ_FAILED`、`XRAY_EXEC_PERMISSION_DENIED`、`XRAY_INTEGRITY_FAILED`。M3 接页面时需补对应允许集和三语文案。

校验与后续 spawn 之间仍非内核原子操作。它能拒绝已观测的变化，不能声称防止具有本机写权限的攻击者在返回后替换文件；打包签名、安装目录权限与紧邻启动校验共同构成后续边界。

## 已执行与待执行

固定 Node 22.23.5；Windows 11 x64：

```text
vitest run --config vitest.network.config.ts
  tests/network-xray-platform.test.ts
  tests/network-xray-integrity.test.ts
```

当前结果：34 PASS、5 SKIPPED，共两个测试文件。覆盖五平台契约、关闭状态、环境过滤、开发准备目录、v2 不降级、文件被修改/替换、打开后增长时的有界读取、缺失/超限、硬链接、协议错配和目录 junction。真实 POSIX 的悬空文件 symlink，以及四平台可执行位/group-other写/setuid/setgid用例在 Windows 明确跳过，等待原生 M1 CI；不能将其计入通过数。

desktop TypeScript 检查通过。报告 [platform-verifier-windows-tests.json](platform-verifier-windows-tests.json) 保留断言结果；[证据清单](platform-verifier-evidence.json) 记录源码摘要、命令和范围。测试二进制为仅供格式验证的合成 header，从未执行；真实官方资产、宿主启动和产品链路需要各自独立证据。

M3 接入时必须由受信任的 dev 启动流程完成 prepare/finalize 并明确提供可验证的阶段目录；不会默认扫描旧 resources 或通过可编辑 pointer 启动任意缓存。旧 Windows 兼容只能由明确指定的 legacy 目录进入同一 verifier。
