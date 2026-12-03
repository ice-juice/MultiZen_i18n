# M1 资产与运行时验证基础

M0 已通过 CI #7 并冻结 HTTP UDS 方案。本阶段实现共用 schema/格式校验、隔离 prepare/finalize/verify、平台契约与只读 verifier，阶段结果记录在上级 progress.json。M1现已在 [原生CI #2](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47017992156) 五个平台全部通过，提交 `eea6b326f689b58630671adb4e49161d9f46756aa5eb5571cc8027c3f76153a9`；[下载回执](../evidence/m1/ci-runs/47017992156/verified-downloads.json) 与 [源码绑定](../evidence/m1/ci-runs/47017992156/source-binding-review.json) 保留精确摘要。四POSIX各39项verifier测试全部执行，Windows34项通过/5项POSIX专用skip；每个目标的真实官方资产准备同时通过。

当前本地证据：

- [平台与 verifier 契约](platform-verifier-contract.md) 和 [测试证据](platform-verifier-evidence.json)：最初本地34通过/5个POSIX专用skip；最终CI中5项已在四个原生POSIX目标执行通过。
- [实际Windows资产读回](windows-verifier-smoke.json)：将官方core与已编译Windows宿主交给生产verifier，v2摘要与格式通过，不是完整应用启动。
- [构建资产命令](../../../apps/desktop/scripts/xray/README.md)：五平台真实core准备、Windows原宿主编译/最终化/握手与EOF回收；POSIX成品等待M2真实宿主。
- [M2协议契约](process-adapter-contract.md)：prepared前建立监管、避免guardian继承配置、host持续持有port0监听、check与服务同监管。

新增 [.github/workflows/xray-assets.yml](../../../.github/workflows/xray-assets.yml) 在每种原生架构执行本target官方资产准备与真实文件权限用例，记录当前commit和源文件摘要。不会将Windows上的skip计为POSIX通过，也不创建Release或标签。

这是尚未集成的阶段工作区：VlessRuntimeService的资源定位与新verifier、predev、package-windows及其余打包入口仍需后续统一接入。无参prepare现在明确拒绝，源manifest已变为v2；不能声称旧业务入口和原打包命令在此中间态已可用，不合主或发布此中间态。最终M3–M6须闭合这些入口，并完成双浏览器、程序/链式代理、安装升级和回退验收。

首次CI暴露四项故障注入夹具未对临时目录别名作canonical处理，生产verifier使用realpath导致hook未命中。修复仅在测试fixture规范路径并断言每个注入实际发生一次，原拒绝条件保留，第二轮五平台全通过。历史失败保留，不写成第一轮通过。

Developer ID finalize当前明确拒绝（XRAY_SIGNING_MODE_UNSUPPORTED）；当前Mac只接受真实ad-hoc验证。正式Apple信任链与公证为后续独立增强，不凭证书显示名声称已支持。
