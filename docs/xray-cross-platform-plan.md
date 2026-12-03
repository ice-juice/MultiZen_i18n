# Xray 跨平台方案（方案 A：官方多平台二进制 + 跨平台宿主）

- 状态：设计稿，待实现
- 日期：2026-12-03
- 适用范围：MultiZen Desktop（Electron 33 / macOS / Windows / Linux）
- 关联问题：内置 Xray 当前仅支持 Windows x64

> 2026-12-03 评审补充：已形成 [需求评估](xray-cross-platform-requirements-review.md) 与 [开发方案](xray-cross-platform-development-plan.md)。下文保留为原始方案输入；宿主强杀回收、签名后摘要、目标架构、平台验收和工期等调整见评审文档，尚未实施。

---

## 1. 背景

当前内置 Xray（VLESS / REALITY）只在 Windows x64 上可用，macOS 与 Linux 用户在
UI 中能创建节点和实例，但预检会直接失败：

```
XRAY_PLATFORM_UNSUPPORTED = "Bundled Xray currently supports Windows x64 only."
```

原因不是 Xray 本身不支持这些平台：XTLS 官方对 v26.11.9 已发布
`Xray-macos-arm64-v8a.zip`、`Xray-macos-64.zip`、`Xray-linux-64.zip`、
`Xray-linux-arm64-v8a.zip`。缺的是应用侧的资产、宿主进程、打包与门禁。

## 2. 目标与非目标

### 目标

1. macOS arm64 / x64 与 Linux x64 / arm64 支持内置 Xray 实例。
2. 保持现有 Windows x64 行为不变（继续使用 `XrayHost.exe`）。
3. 保持现有安全不变量：配置不进 argv、只监听回环、应用退出即杀 Xray、
   启动前校验二进制哈希与格式、启动前 `-test` 校验配置。
4. 复用现有 `VlessRuntimeService` 的 `preflight / enable / disable / restart /
   acquire / states` 接口与 UI，不重写网络层。
5. 产物按 arch 分别构建（沿用现有 CI 的 mac arm64 / x64 双 runner）。

### 非目标

- 不改协议实现，不换 sing-box / mihomo，不做 in-process / WASM。
- 不做 TUN、不做系统全局代理、不引入 geoip/geosite（与当前配置一致）。
- 不做 Xray 内核的自动热更新（版本继续在 manifest 中固定）。
- 不追求 Mac App Store 上架（App Sandbox 下无法随意拉起子进程）。

## 3. 现状与差距

| 层 | 位置 | 现状 |
| --- | --- | --- |
| 资产清单 | `apps/desktop/resources/xray/manifest.json` | 只有 `win32/x64` 与 `Xray-windows-64.zip` |
| 平台门禁 | `apps/desktop/src/main/xray/VlessRuntimeService.ts` `preflight()` | `process.platform !== "win32" \|\| process.arch !== "x64"` 直接抛 `XRAY_PLATFORM_UNSUPPORTED` |
| 二进制校验 | 同上 | 只认 PE 头（偏移 `0x3c` + `0x8664`），并要求 `host-integrity.json` |
| 启动方式 | `VlessRuntimeService.startOwned()` | 固定 `xray.exe` + `XrayHost.exe`（Windows Job Object 宿主） |
| 打包 | `apps/desktop/electron-builder.yml` `extraResources` | 过滤 `*.exe`；macOS 包内只有 LICENSE/NOTICE/manifest，无二进制 |
| 预构建 | `apps/desktop/scripts/prepare-xray.mjs` | 仅由 `package-windows.mjs` 调用，且编译 C# 宿主 |
| 进程守卫 | `apps/desktop/resources/xray/XrayHost.cs` | Job Object `KILL_ON_JOB_CLOSE` + 父进程 watcher + stdin EOF watcher + `GetExtendedTcpTable` 端口归属校验 |
| 文案 | `apps/desktop/src/shared/i18n/locales/*/errors.json` | 三语硬编码“仅支持 Windows x64” |

结论：任何方案都必须同时改这四层（资产、打包、启动/门禁、文案与测试）。

## 4. 总体方案

方案 A：**按平台打包官方未修改的 Xray 二进制**，用一个跨平台宿主进程替代
`XrayHost.exe` 的 POSIX 等价物：

```
Electron main (VlessRuntimeService)
        │  stdin: JSON 配置（单行）
        │  stdout: {"ready":true,"pid":N}
        ▼
  宿主进程 host.mjs（Windows 仍用 XrayHost.exe）
        │  spawn(detached) + 进程组
        ▼
   xray run -format=json -c stdin:
        │  SOCKS5 127.0.0.1:<port>
        ▼
   上层 profile / App 代理 / 链式代理
```

宿主保持与现有 Windows 宿主相同的 I/O 契约，主进程侧只改“选哪个宿主、
哪个二进制、如何校验”，网络路由与租约逻辑不动。

为什么不用其他方案（简述）：

- **sing-box / mihomo**：跨平台但 GPL-3.0、体积更大、需要重做配置与测试。
- **WASM / 进程内**：REALITY 与性能不成熟，崩溃会影响主进程。
- **运行时下载 Xray**：只有 16 MB，收益不大，却引入首启联网、校验、隔离属性问题。
- **launchd/systemd 托管**：安装与权限复杂，Windows 仍需另一套。

## 5. 资产与 manifest

### 5.1 官方资产（v26.11.9，已核实存在）

| 平台 | 资产 | 大小 | 说明 |
| --- | --- | --- | --- |
| darwin-arm64 | `Xray-macos-arm64-v8a.zip` | 15.32 MB | Apple Silicon |
| darwin-x64 | `Xray-macos-64.zip` | 16.51 MB | Intel / Rosetta |
| win32-x64 | `Xray-windows-64.zip` | 16.70 MB | 现有 |
| win32-arm64 | `Xray-windows-arm64-v8a.zip` | 15.01 MB | 可选，后续 |
| linux-x64 | `Xray-linux-64.zip` | 16.75 MB | AppImage |
| linux-arm64 | `Xray-linux-arm64-v8a.zip` | 15.23 MB | AppImage |

每个 zip 旁都有 `.dgst`，内容形如：

```
MD5= …
SHA1= …
SHA2-256= 233f0c66681cd0726f81a6b2b6ed6a5710869e312047b522e46ed53035bebd26
SHA2-512= …
```

构建脚本从这里取 SHA-256，不要手抄。

### 5.2 manifest 新结构

```json
{
  "version": "26.11.9",
  "assets": {
    "win32-x64":    { "url": "https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-windows-64.zip", "sha256": "<现有值>" },
    "darwin-arm64": { "url": "https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-macos-arm64-v8a.zip", "sha256": "233f0c66681cd0726f81a6b2b6ed6a5710869e312047b522e46ed53035bebd26" },
    "darwin-x64":   { "url": "https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-macos-64.zip", "sha256": "<从 .dgst 取>" },
    "linux-x64":    { "url": "https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-linux-64.zip", "sha256": "<从 .dgst 取>" },
    "linux-arm64":  { "url": "https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-linux-arm64-v8a.zip", "sha256": "<从 .dgst 取>" }
  },
  "host": {
    "win32-x64": { "file": "XrayHost.exe", "sha256File": "host-integrity.json" },
    "posix": { "file": "host.mjs", "sha256": "<构建时写入>" }
  },
  "source": "https://github.com/XTLS/Xray-core/tree/v26.11.9",
  "license": "MPL-2.0"
}
```

约定：

- key 使用 `${platform}-${arch}`，与 Node 的 `process.platform` / `process.arch` 对齐。
- 旧的 `platform` / `architecture` / `url` / `archiveSha256` 字段可以保留一个版本的
  兼容读取，随后删除。
- `host-integrity.json` 继续由 Windows 构建生成；POSIX 宿主是 JS，直接写哈希或
  交给 App 签名保证。

## 6. 详细实现

### 6.1 `scripts/prepare-xray.mjs` 泛化

职责：按当前构建平台准备 `resources/xray/`。

1. 读取 manifest，选 `assets[`${process.platform}-${process.arch}`]`；不支持则显式失败。
2. 下载 zip（带超时、失败重试一次），校验 zip 的 SHA-256。
3. 解压到临时目录，只取 `xray` / `xray.exe`（忽略 geoip/geosite/README）。
4. 校验解压后二进制的 SHA-256（上游 zip 内文件哈希未直接给出时，可在首次
   `prepare` 后把解压产物哈希写回 manifest；或者信任 zip 哈希即可，运行时再校验
   解压产物的哈希。推荐后者：manifest 增加 `executableSha256`，由第一次构建生成）。
5. POSIX：`chmod 0o755`；macOS：`codesign --force --sign - xray`（ad-hoc）。
6. Windows：保留现有 `csc.exe` 编译 `XrayHost.exe` 的逻辑与 `host-integrity.json`。
7. 输出 `manifest.runtime.json` 只包含当前平台资产，避免把全部平台元数据带进包。

构建脚本接入：

- `package-windows.mjs` 已调用 prepare。
- `build:mac`、`build:linux` 增加 `prebuild` 或 electron-builder `beforePack` 调用。
- CI 的 matrix 每台 runner 只准备自己的平台，天然避免跨平台混淆。

### 6.2 打包配置

`apps/desktop/electron-builder.yml`：

```yaml
extraResources:
  - from: resources/xray
    to: xray
    filter:
      - "xray"          # POSIX 二进制
      - "xray.exe"      # Windows 二进制
      - "XrayHost.exe"  # Windows 宿主
      - "host.mjs"      # POSIX 宿主
      - "*.json"
      - "LICENSE"
      - "NOTICE.txt"
```

注意：

- `resources/xray/.gitignore` 目前忽略 `xray.exe` / `XrayHost.exe` /
  `host-integrity.json`，需要增加 `xray` 与 `host.mjs`（或统一改为忽略
  `xray*`、`XrayHost*`、`host-integrity.json`）。
- mac 分 arch 构建，不要在一个包里混两个架构的二进制。
- AppImage 会保留可执行位；仍建议 prepare 阶段显式 `chmod`。
- `NOTICE.txt` 更新为“各平台官方未修改二进制”，并保留 MPL-2.0 与源码链接。

### 6.3 POSIX 宿主 `host.mjs`

启动契约与 `XrayHost.exe` 保持一致：

- argv：`<host.mjs> <xrayPath> <parentPid> <port>`
- stdin：一行 JSON 配置（≤ 64 KB）
- stdout：就绪后输出 `{"ready":true,"pid":<xraypid>}`，随后保持运行
- 退出码：2 参数错误、3 父进程无效、4 无 Job（POSIX 不适用）、9 启动超时、
  10 异常（与现有约定对齐，便于测试）

伪代码：

```js
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";

const [xrayPath, parentPidRaw, portRaw] = process.argv.slice(2);
const parentPid = Number(parentPidRaw);
const port = Number(portRaw);
const xrayArgs = ["run", "-format=json", "-c", "stdin:"];

let child;
let stopped = false;

function killGroup(signal = "SIGKILL") {
  try { process.kill(-child.pid, signal); } catch {}
}
function shutdown(code = 0) {
  if (stopped) return;
  stopped = true;
  killGroup();
  process.exit(code);
}

// 父进程消失：stdin EOF（Electron 退出/被 SIGKILL）或轮询兜底
process.stdin.on("end", () => shutdown(0));
process.stdin.on("error", () => shutdown(0));
setInterval(() => {
  try { process.kill(parentPid, 0); } catch { shutdown(0); }
}, 500).unref();

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
process.on("SIGHUP", () => shutdown(0));

child = spawn(xrayPath, xrayArgs, {
  detached: true,
  shell: false,
  stdio: ["pipe", "ignore", "ignore"],
  env: {}, // Xray 不需要环境；如需 CA 可传 SSL_CERT_FILE
});
child.once("exit", (code) => process.exit(code ?? 0));
child.once("error", () => process.exit(10));

// 等配置 -> 校验端口归属 -> 报就绪
const line = await readOneLine(process.stdin); // ≤64KB
child.stdin.end(line);
await waitForListener(port, child.pid, 10000);
process.stdout.write(JSON.stringify({ ready: true, pid: child.pid }) + "\n");
```

要点：

1. **进程组**：`detached: true` 让 xray 拥有独立进程组，`kill(-pid)` 一次带走
   它可能产生的子进程；supervisor 自身退出前务必执行。
2. **父进程死亡**：Electron 正常 quit 会 `stdin.end()`；被 `SIGKILL` 时管道关闭
   触发 `end`；轮询 `process.kill(parentPid, 0)` 作为兜底。
3. **端口归属**：必须确认监听者就是刚拉起的 xray，而不是同一端口上的其他进程。
   - macOS：`lsof -nP -iTCP:<port> -sTCP:LISTEN -Fp`，解析 `p<pid>`。
   - Linux：解析 `/proc/net/tcp`（state `0A`）拿 inode，再扫 `/proc/<pid>/fd`
     匹配 `socket:[inode]`；容器/AppImage 里通常没有 `lsof`，不要依赖它。
   - 若归属校验失败：杀进程组，退出 9。
4. **超时**：配置写入后 10s 内必须拿到监听；否则退出 9，主进程按
   `XRAY_START_FAILED` 处理。
5. **环境**：不继承 Electron 的环境（避免把 token、代理变量带给 Xray）；
   若未来需要自签 CA，再显式传 `SSL_CERT_FILE`。
6. **配置走 stdin**：UUID 永远不出现在 `ps` 的 argv 里，保持现状。
7. **stderr/stdout**：Xray 自身输出丢弃；supervisor 的 stdout 只输出协议行，
   避免污染 JSON 解析。

可选强化（后续）：用 Go 写 ~1 MB 的静态宿主，macOS 用 `kqueue(NOTE_EXIT)`、
Linux 用 `prctl(PR_SET_PDEATHSIG)`，去掉轮询并保证 supervisor 被 SIGKILL 时
内核直接带走 Xray。Node 版在正常退出与父进程 SIGKILL 场景已能覆盖。

### 6.4 `VlessRuntimeService` 改动

1. **平台 allowlist**：

```ts
const SUPPORTED = new Set([
  "win32-x64",
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
]);
```

`preflight()` 不再写死 `win32`，返回 `platform: `${process.platform}-${process.arch}``。

2. **二进制名与路径**：

```ts
const binary = process.platform === "win32" ? "xray.exe" : "xray";
const host = process.platform === "win32"
  ? { file: "XrayHost.exe", args: [binaryPath, String(process.pid), String(port)] }
  : { file: "host.mjs", args: [binaryPath, String(process.pid), String(port)] };
```

POSIX 宿主用 Electron 自身作为 Node 运行：

```ts
spawn(process.execPath, [hostPath, ...host.args], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
  shell: false,
});
```

3. **格式校验**（替换只认 PE 的逻辑）：

| 平台 | 校验 |
| --- | --- |
| win32 | 偏移 `0x3c` → PE 头；machine `0x8664`（x64）或 `0xAA64`（arm64） |
| darwin | Mach-O magic `0xFEEDFACF`（64 位 LE）；cputype `0x0100000C`（arm64）/ `0x01000007`（x86_64） |
| linux | ELF magic `0x7F 45 4C 46`；e_machine `0x3E`（x86-64）/ `0xB7`（AArch64） |

4. **完整性**：

- xray 二进制按 manifest 的 `executableSha256` 校验；
- Windows 继续校验 `host-integrity.json`；
- POSIX 校验 `host.mjs` 哈希（构建时写入 manifest），macOS 额外可
  `codesign --verify` 宿主与二进制（可选）。

5. **校验配置**：保留 `xray run -test -format=json -c stdin:`，macOS 已实测通过。

6. **环境变量**：Windows 分支保留 `SystemRoot/TEMP`；POSIX 分支传
   `{ PATH, TMPDIR }` 或空对象，不要透传全量 `process.env`。

7. **停止逻辑**：`stdin.end()` → 宿主杀进程组；2s 后仍未退出则
   `host.kill()`；与现有 `stop()` 行为一致。

### 6.5 UI 与 i18n

- `XRAY_PLATFORM_UNSUPPORTED` 改为按平台表达，例如：
  - en: `Bundled Xray is not available on this platform (macOS arm64).`
  - zh-CN: `当前平台暂不支持内置 Xray（macOS arm64）。`
- 预检结果展示 `${platform}-${arch}`（XrayPanel 已有 `preflightOk` 消息）。
- 平台不支持时隐藏/禁用“启动”按钮，而不是让用户点完再报错。
- 保留“外部 SOCKS/HTTP 代理”“app 级代理”作为无 Xray 时的替代路径。

### 6.6 签名与公证（macOS）

- ad-hoc（当前发布方式）：
  - prepare 阶段 `codesign --force --sign - resources/xray/xray`；
  - 打包后 `codesign --force --deep --sign - MultiZen.app`；
  - 用户首次打开可能仍需右键或 `xattr -cr`。
- Developer ID + 公证（推荐最终形态）：
  - `codesign --force --options runtime --timestamp --sign "Developer ID Application: …" xray`；
  - electron-builder 的 `mac.binaries` 或 osx-sign 会遍历签名嵌套 Mach-O；
  - 对整个 `.app` 执行 `notarytool submit --wait` + `stapler staple`；
  - 注意：当前 electron-builder 25.1.8 不会把 `identity: "-"` 当作 ad-hoc，
    实际会跳过签名（需修配置/升级），否则公证必然失败。
- App Sandbox / Mac App Store 不适用：沙箱禁止随意拉起子进程，本功能只走
  DMG 直发。

### 6.7 测试与 CI

单元/集成：

- `prepare-xray`：平台选择、哈希不匹配、缺资产报错、chmod 位。
- `VlessRuntimeService`：allowlist、格式校验、preflight 平台字符串。
- 宿主集成（每个平台）：
  1. 启动实例 → SOCKS5 握手 `05 00`；
  2. `SIGKILL` Electron → 500ms 内 xray 消失、端口释放；
  3. 再次启动 → 端口可复用；
  4. 篡改 xray 哈希 → create/start 报 `XRAY_PREFLIGHT_FAILED`；
  5. `ps` 中不出现 UUID。
- 现有 `scripts/test-xray-host.mjs`、`test-xray-protocols.mjs` 目前 Windows-only，
  按平台参数化；`test-network*.mjs` 同步扩展。

CI：

- release.yml 已是 win/mac(arm64)/mac(x64)/linux 矩阵，把 `prepare-xray` 接入
  各平台构建步骤；
- 增加一条“打包后校验”：哈希、架构、`codesign --verify`（mac）；
- 在 mac runner 上跑宿主集成用例。

## 7. 安全不变量（实现时必须保持）

1. VLESS UUID/密码只经 stdin，不进 argv、不进日志。
2. Xray 只监听 `127.0.0.1`，UDP 关闭（与现有 `xrayConfig` 一致）。
3. 应用退出、崩溃、被 SIGKILL 后，Xray 必须被回收，不留下孤儿 SOCKS 端口。
4. 启动前校验二进制哈希与可执行格式；校验失败直接拒绝启动。
5. 启动前用 `-test` 校验配置，非法配置不落地。
6. 宿主与 Xray 使用最小环境变量，不继承应用密钥。
7. 端口归属校验通过后才报告 ready，避免连到别的进程。

## 8. 分阶段计划与工作量

| 阶段 | 范围 | 交付 | 估算 |
| --- | --- | --- | --- |
| P1 | macOS arm64 | manifest/prepare/宿主/preflight/打包/测试，可在本机验证 | 1–2 天 |
| P2 | macOS x64 + Linux x64/arm64 | 同一套代码换资产，补 `/proc` 校验与 CI | +2 天 |
| P3 | 签名/公证 + Windows arm64（可选） | Developer ID 流水线、嵌套签名、arm64 宿主 | +1–2 天 |

验收标准（P1）：

- macOS arm64 上创建 VLESS 节点 → 预检通过 → 实例启动 → 本机 SOCKS5 可用；
- 退出应用后无残留 `xray` 进程与监听端口；
- 篡改二进制后预检失败；
- 打包产物含 `Resources/xray/xray`、`host.mjs`，且签名校验通过；
- Windows x64 原有测试全绿，行为无变化。

## 9. 风险与回退

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| supervisor 被 SIGKILL，xray 残留 | 端口占用、后台代理 | 管道 EOF 兜底覆盖父进程退出；后续可换 kqueue/pdeathsig 原生宿主 |
| 端口归属校验依赖系统工具 | Linux 无 lsof | Linux 只走 `/proc`；macOS 用系统自带 lsof |
| 上游资产命名/版本变化 | 构建失败 | manifest 固定版本 + `.dgst` 校验；升级走独立 PR |
| macOS 未公证导致拦截 | 用户无法双击打开 | 短期文档说明 `xattr -cr`；长期 Developer ID + notarize |
| 打包脚本删除 workspace 链接 | 二次构建失败 | 构建前重新 `yarn install`（现有行为，文档注明） |

回退策略：按平台 feature flag 关闭 Xray 入口（保留外部代理），不影响
Chromium/Camoufox 主流程。

## 10. 附录

### A. 本机实测记录（2026-12-03）

- 环境：macOS 26.7 arm64，Xray 26.11.9。
- 资产：`Xray-macos-arm64-v8a.zip`（15.32 MB），SHA-256
  `233f0c66681cd0726f81a6b2b6ed6a5710869e312047b522e46ed53035bebd26`
  与官方 `.dgst` 的 `SHA2-256` 一致。
- `xray version` → `Xray 26.11.9 … go1.27.3 darwin/arm64`。
- `xray run -test -format=json -c stdin:` → `Configuration OK`。
- 实际监听 `127.0.0.1:18080`，SOCKS5 问候返回 `05 00`。
- 结论：macOS 二进制与 stdin 配置方式可用，缺口仅在应用集成。

### B. 参考资料

- Xray-core releases：<https://github.com/XTLS/Xray-core/releases/tag/v26.11.9>
- Xray 文档：<https://xtls.github.io/>
- 现有实现：`apps/desktop/src/main/xray/VlessRuntimeService.ts`、
  `apps/desktop/resources/xray/XrayHost.cs`、
  `apps/desktop/scripts/prepare-xray.mjs`
- MPL-2.0：<https://www.mozilla.org/en-US/MPL/2.0/>
