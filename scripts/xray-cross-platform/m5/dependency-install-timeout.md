# Linux 原生任务的依赖安装时限

主任务从认证 Actions UI 观察到候选 `0c974da` 的 [run 47225546940 / linux-x64 job 144678765062](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47225546940/job/144678765062) 在 `Install desktop and native build prerequisites only in this disposable job` 超过一小时，尚未进入 setup-node 或源码记录。此时产品、私有桌面和兼容性场景均未执行；没有原始步骤日志证明具体是镜像网络、APT 锁还是包安装脚本阻塞，不将其归为 Xray 业务失败。

b3e、4b、0c 三个候选的 Linux workflow 原字节相同，SHA256 为 `28db8208ca484fc9735750474146d8976fab79e79c5455abd63d8bc0aeaa9bf9`。旧依赖步骤只有整个 job 的 300 分钟上限，缺少独立时限。此前 b3e 的原始 job 记录中，该步骤在 [x64](../evidence/m6/native-review/47213254141/linux-x64/retained-text/provenance/job.json) 用时 19 秒、[ARM64](../evidence/m6/native-review/47213254141/linux-arm64/retained-text/provenance/job.json) 用时 22 秒；历史成功不保证新 runner 的 APT 服务状态。

[Linux workflow](../../../.github/workflows/xray-linux-product.yml) 现在将依赖步骤限制为 12 分钟。update 和 install 共用 HTTP/HTTPS 各 30 秒的网络超时、最多 2 次下载重试、60 秒 DPkg 锁等待，并通过 sudo 后的 `env DEBIAN_FRONTEND=noninteractive` 禁止 debconf 交互。网络和锁参数分别约束相应操作，12 分钟步骤上限负责累计耗时及其他安装停滞；不把单次网络超时当作整个步骤的截止时间。

两种 Ubuntu 的原包清单、`--yes --no-remove`、APT 默认签名验证、软件源及 FUSE 检查保持原样；没有添加失败忽略、自动取消其它运行或全局配置修改。APT 失败或步骤超时仍导致该 job 失败。诊断时先读取上述依赖步骤末尾日志，确认停在 update、下载、锁等待、`Setting up` 或 `Processing triggers`，再决定是否需要额外修复。

本地验证仅覆盖 YAML 解析、该步骤的 `bash -n` 语法、包清单/其它步骤不变及差异检查；没有安装系统依赖，也没有新增原生通过证据。macOS 13 在开发方案、progress 和 release README 中一致保留为后续真实机器待验项，与本次 Linux 准备步骤修复独立。
