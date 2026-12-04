# KF04 双目标原件复核：用例通过，运行失败

候选 `18a40a70170865096c4d5735cd8fc709a0aae033634449fc99e17f2dd823dbdd`，运行 [47309428410 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47309428410)，固定用例 `KF04-owner-and-guardian`。

双目标首次原始 case-report 均为 `PASS_RECOVERY_VERIFIED`，生产 decoder 接受原故障 ZIP，case 与 collection 分别独立 reduce 后均匹配原 reduction。原始 case 自身已有完整恢复记录，没有借后续 collection 修复失败。两目标都按 guardian → owner 发送 SIGKILL，所有 20 个登记 actor 和 20 个自有进程组停止，账户配置精确恢复，私有 Keychain 缺失；原 fixture 保持 `RUNNING`。

Intel 复核执行固定候选的隔离 40 模块闭包，运行前后逐模块 SHA-256 检查；ARM 在后续源码修正前已验证候选匹配的生产模块。411 项源码声明及前置 `47296148974` 两架构原 ZIP/每份 19 项原件分别核验通过。两个目标各 97 份 ZIP 条目保留原始字节。

**整体运行仍为 Failure，不能用于 K3 准入。** Intel job 的四个固定故障步骤全部成功，分别耗时 4m 57s、2m 19s、2s、0s；随后独立的 `Upload candidate bytes and raw evidence even when release gates are incomplete` 步骤在创建 artifact 时报 `ENOTFOUND`，job 和整体运行因此失败。完整故障原 ZIP 已成功产生并保存。当前证据只证明 GitHub 上传请求报错，不推断 DNS 的底层原因，也无需因此修改产品代码。

K3 的 `validateFaultRun` 和 `validateFaultJobs` 明确要求原 run/job 为 success；目标原件通过不能代替这项要求。本次没有伪造 API 对象或重新执行认证 API 准入，依据实际 UI 状态和已有生产契约保留“不准入”结论。

- [双目标结构化判定](pair-review.json)
- [ARM 原始证据复核](darwin-arm64/review.md)
- [Intel 原始证据复核](darwin-x64/review.md)
- [最终运行 UI 原字节](run-final-ui-metadata.json)
- [Intel 上传失败日志原字节](darwin-x64/upload-failure-ui-metadata.json)

本复核没有执行新原生故障、信号、Keychain 操作或源代码修改。后续候选需按自己的同源正常与故障原件重新验收。
