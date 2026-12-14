# 原产物发布器

操作入口与发行范围见 [正式发行文档](../../../app-release/README.md)。

`publish.py` 验证 tag、源码、已提交发行策略、实际原生证据和产物摘要；`pipeline.py` 从当前或显式指定的原始 run / attempt 收集证据，组装原始安装包、派生更新元数据并按请求上传草稿或正式发布。

`metadata.py` 只派生 YAML、blockmap 和 SHA256SUMS.txt，不重打包安装包。`transport.py` 对每个远端资产重新校验大小和 SHA-256；不同计划、未知额外资产、同名不同内容和网络结果不确定均阻止继续写入，不删除或覆盖资产。

首发支持 Windows x64 与两个 macOS 架构，macOS 15 起。平台策略与本次候选源码绑定；历史五平台 M6 研究报告不会因此变成全平台正式发布资格。`release/scope.py` 读取已验证的 Windows NSIS 版本循环、Mac 真实应用版本循环和原生最低系统观察，给出当前分发方式的资格。自动更新端到端、可信签名与公证不在已验证声明中。

恢复发布仍检验原始 run、attempt、源码、artifact ID/digest、ZIP、receipt、包字节和发布计划；当前运行只做读取、派生元数据与发布，不重新构建产品。安装包已过期或源码不同时不能恢复。

本目录旧的 proposed workflow 和 patch 是首次接线的历史评审材料；当前唯一执行入口为仓库 `.github/workflows/release.yml`。
