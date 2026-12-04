候选 `3f4d71b728b68dadab50d732324c81793adfb83e4a96d9336ea1d48ce658859c` 的双 Mac 普通 K2a 原件独立复核通过，运行 `47336918971`、attempt 1。跨架构纯验证器 `validateK2aPair` 通过；两端独立恢复均为 `PASS_INDEPENDENT_KEYCHAIN_RECOVERY`。

最终登录页面观察为 **Success，38m 20s**，单独逐字节保存为 [final-ui-observation.json](final-ui-observation.json)，来源为 `.runtime/product-artifacts-47336918971-final.json`。ARM 的原始 part2 页面和 Intel 的原始 part4 页面仍分别保存于各自的 `artifact-list-metadata.json`，没有替换为最终页面；它们记录的是当时的 In progress。先前形成的 [pair-prerequisite-review.json](pair-prerequisite-review.json) 保留其“最终状态待观察”的原始时间边界，最终双端结果见 [pair-review.json](pair-review.json)。

- ARM：fixture 产物 `15843940224`，68652 字节，SHA-256 `3b39e8a5f7ac9dc0c4074cb851697473d2e9714f8d0ef6cfbf39048447fce8a8`；K2a 产物 `15843061003`，133262 字节，SHA-256 `3a0a0f69eb4f42f407efe99d539be7635edafb97bb48f6c4f7d330cea0802594`。详见 [ARM 独立复核](darwin-arm64/independent-review.json)。
- Intel：fixture 产物 `15846526968`，68144 字节，SHA-256 `2236ff319b481b91fdaeb925eb71a62d4737af95f0276c571ccb0b34424ab66a`；K2a 产物 `15846162265`，132736 字节，SHA-256 `ea9d5587cab26c625c325d0f695ff81b8284dccee2ad91e770a3520afe63026b`。详见 [Intel 独立复核](darwin-x64/independent-review.json)。

四个 ZIP 均在下载完整且字节稳定后核对实际页面摘要。各 K2a ZIP 的 19 项原件全部保存，各 fixture ZIP 的 3 项文件均与对应 K2a 原件逐字节一致。每端 411 项报告源码绑定到准确候选 Git blobs，合计 822 项绑定，两个架构的源码集合与摘要完全一致。40 个纯验证模块从该候选隔离复制后执行，未使用共享工作区后来变化的源码。

两端原始身份/ACL/Keychain 创建链、元数据、封存状态、权限与恢复图均通过。A/B/D/A 四次真实原生探针各完成 83 字节加密往返，每次记录 4 个 actor；使用真实打包 Electron 身份，未启用 mock Keychain 或 password-store 替代。未授权读取均被拒绝，返回 `-25293` 且 0 字节。正常清理确认自有 actor 停止、原配置恢复、私有 Keychain 删除；guardian 独立观察与后续独立恢复也通过。

ARM 记录 1 次直接 Popen 复查：PID `52557`，槽位 `active_fault_child`。第一次 BSD 查询为 `bytes=0, errno=3, killResult=0`，UNKNOWN 原始记录完整保留；本实例持有的 Popen 从未退出变为返回 0 后授权第二次查询，第二次真实确认 `killResult=-1, killErrno=3` 的 ESRCH 消失。两次 stdout/stderr 的长度和 SHA-256 均独立重建一致。该直接路径未导出单调时钟或 Popen 对象身份，相关约束只能按准确源码绑定判断。

ARM 的已登记后代复查为 0 次；Intel 的直接 Popen 与已登记后代复查均为 0 次。因此本轮普通 K2a 不宣称实际覆盖了已登记后代复查，也不以另一次 SDK 结果替代本轮数据。离线复核已分别支持两种记录格式，但只有实际出现的分支计入本轮结果。未导出的 durable journal 不被宣称为已离线重放。

本结论只确认同源普通 K2a 与独立恢复，以及实际最终页面状态。故障运行的 API 准入、具体故障结果、K3 业务结果和发行验收仍需各自原件。步骤 `exit code 2` 注释只保留未完成发行收据的边界，不能据此推断 ARM job 失败，也不能因为最终 run 为 Success 就升级为完整发行通过。最终页面观察不是 API run/attempt 认证，本复核未授予故障准入、业务验收或发布授权。

复核仅执行离线解码、文件哈希、准确候选纯验证器与跨架构图校验，没有执行原生程序、产品、测试、浏览器操作或提交。原始文件和历史失败状态均未改写。
