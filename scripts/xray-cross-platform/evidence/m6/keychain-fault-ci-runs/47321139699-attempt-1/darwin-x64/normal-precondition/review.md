# Intel 正常前置失败原件复核

原 fixture 为 `FAIL / NATIVE_HELPER_FAILED_process_1`。尚未完成 A 的正常 probe；故障注入、故障恢复和故障原件重算步骤均跳过，不能授予 KF01 资格。

原诊断先观察到 A Renderer PID 77171、start 1796384122651930、UID 501、PPID/PGID 77124 和准确 executable，随后同 PID 的 BSD 查询为 bytes=0、errno=3、expected=136，而 kill(0) 成功，原查询保持 UNKNOWN。原父链为 Renderer→A 77124→Node 77106→owner 76586。目标不是 lease 直接持有的 Popen，失败查询没有带 expected 身份。

后续恢复通过：27 份 actor 记录均 absent，23 个已登记组无匹配；config/helper/environment 与原账户配置均绑定一致。Renderer 同一 pid/start 出现在恢复记录中，不能据此确定最初失败时的状态。三文件包没有原 journal，复核不声称完整重放进程树。

fixture 另记录一次既有直接 Popen 重查：Node 77106 首次从 live 变为 returnCode 0，第二次查询得到真实 ESRCH/absent。它发生在该失败之后的清理观察，不改变 Renderer 引起的原始 FAIL。

原 ZIP 为 71,086 字节，SHA-256 `b4b5282b9767d93807cd5cf54e313c28601a381e67c0077bfd843485017d5cbc`；三份 JSON、artifact/step UI 均保持原字节。411 条源码精确绑定 `a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491`。失败诊断 147 字节摘要也已重建核对。复核仅读取原件和 Git 源码，不调用原生程序、Keychain 或信号。
