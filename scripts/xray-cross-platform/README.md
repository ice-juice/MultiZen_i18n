# Xray 跨平台实施与验收

本工作包按 [开发方案](../../docs/xray-cross-platform-development-plan.md) 执行 M0–M6。M0 已在 [CI #7](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47010528271) 通过，方案已据实际结果修订。M1 资产与校验、[M2 原生宿主与适配器](m2/RESULTS.md)、[M3 服务/UI/真实协议](m3/RESULTS.md) 均已通过五平台原生 CI。M4 原生安装/双浏览器、M5 两架构实际挂载 AppImage 矩阵已在各自候选范围内通过。M6 正在完成跨版本安装、平台禁用恢复和 Mac 私有 Keychain 验证；尚未完成同一最终候选的完整发行验收。阶段状态见 [progress.json](progress.json)。

使用独立开发分支 `feat/xray-cross-platform`，保留搜索功能工作区的进行中改动。三个子任务分别负责进程监管、官方资产与签名、平台与系统加密；根代理负责交叉审查、Windows 基线、CI 及门禁汇总。

## M0 证据入口

- [当前结果与设计修正](m0/RESULTS.md)：原生通过项、端口复用风险、SOCKS UDS 否证及剩余门禁。
- [进程监管探针](m0/process-host/README.md)：真实官方 core、原生进程回收与故障注入；与完整产品验收分开。
- [资产与签名探针](m0/assets-signing/README.md)：固定版本的五平台资产、签名顺序正反例、builder 接口审计。
- [平台与系统加密探针](m0/platform-acceptance/README.md)：精确 Node/Electron、实际 safeStorage、Electron SQLite ABI 与 Linux 私有密钥会话。
- [Windows 宿主基线](m0/windows-baseline.py)：隔离编译现有宿主，重复父进程退出、宿主退出、外来端口保留三个场景。
- [CI 证据门禁](m0/check-ci-evidence.py)：缺证据、错架构、源码摘要不同、未执行项和不安全加密后端均不得计为通过。

CI 使用专用 `ci/xray-m0-validation` 分支上的 [M0 工作流](../../.github/workflows/xray-m0.yml)，仅构建和验证，不创建 Release 或版本标签。远端仓库使用 SHA-256 Git 对象，工作流只在 checkout 阶段设置对应对象格式，不影响 npm 的 SHA-1 Git 依赖。

`m0/asset-lock.json` 固定本次审计候选。CI 下载后再次检查它，不能通过在线重新生成摘要来接受一个已变化的上游候选。新平台的 CI 证据写入 `evidence/ci/<platform>/`，带具体运行 ID、源提交与源文件摘要；本地报告不得冒充原生 CI 报告。

当前 WSL 为 Alpine/musl，它的 Linux 内核机制报告只验证机制。Ubuntu 原生桌面、AppImage 和两种浏览器已有独立 GitHub CI 证据；本地 WSL 检查不替代原生产品验证，最低系统和安装升级仍分别验收。

二进制、独立依赖、编译缓存和临时用户目录不进入 Git。报告使用任务相对路径，不包含真实节点凭据；失败证据保留，并记录更正后的判定或实现及重新验证结果。
