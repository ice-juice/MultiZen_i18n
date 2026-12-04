# M0 Darwin getsockopt 布尔值审计

CI6 macOS 私有入口在 Relay 初始化触发 `EXCLUSIVE_LISTENER_OPTIONS_MISMATCH`，而同轮两个 Linux 通过。根代理要求核查读取值是否必须等于整数1，本审计未修改探针。

Apple XNU 的 [bsd/kern/uipc_socket.c](https://raw.githubusercontent.com/apple-oss-distributions/xnu/main/bsd/kern/uipc_socket.c) 在 sogetopt 的 `SO_REUSEADDR` / `SO_REUSEPORT` 等布尔标志分支（5876–5890行）执行：

```c
case SO_REUSEADDR:
case SO_REUSEPORT:
/* other option cases */
    optval = so->so_options & sopt->sopt_name;
integer:
    error = sooptcopyout(sopt, &optval, sizeof(optval));
```

它返回启用标志的位掩码，不归一化为1。已交叉核对的 Darwin x64/arm64 常量是 `SO_REUSEADDR=0x4`、`SO_REUSEPORT=0x200`。因此，在该内核行为下启用ADDR可读到4，禁用PORT应读到0。

正确的跨平台判定是 **ADDR != 0 且 PORT == 0**。记录必须保留原始读取值；如需要可另加规范化布尔字段。不能继续要求raw字典精确等于 `{ADDR:1, PORT:0}`，也不能允许PORT任意非零。

这是对操作系统布尔值表示的纠正，不是放宽独占条件。仍须重新执行两种顺序的外来共绑拒绝与外来服务保持测试；源码核对不代替修正后的 macOS 原生报告。

本次来源 SHA-256：`68d5a0dfb22ad62bca963b3bc3b1c08ed28549f3c7679789a549eae428fa60bc`。Apple main 为语义参考，原生CI报告中实际读取的raw值应作为目标系统证据。
