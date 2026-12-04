SDK 运行 `47334586924` 的双 Mac 原始证据独立复核通过，结论为 `PASS_BOTH_SDK_ORIGINALS_ALL_THREE_NATIVE_MECHANISMS`。本次只授予 SDK 原生进程探针验收，不授予普通 K2a、KF02、K3 或产品业务验收，也不证明历史失败的原因。

冻结候选为 `3f4d71b728b68dadab50d732324c81793adfb83e4a96d9336ea1d48ce658859c`，分支 `ci/xray-keychain-sdk`，尝试次数 1。保存的 Actions 页面记录显示 Success、总耗时 40s、2 个产物。没有据此推断单步骤耗时或完整探针耗时。

原始 ZIP、ZIP 内唯一的 `compile.json` 和页面元数据均逐字节保存。ARM 产物 `15840757052` 为 7242 字节，SHA-256 `ab02e2e0e8d119b37047eb0b9c1ab875a9b76a7c392886fd48fc11dd2cd9e9dc`；Intel 产物 `15840896632` 为 7235 字节，SHA-256 `77d3c7cd8768a85453f48c343ebfbc494727e5cdb6a94799fbd9fe791fb5d570`。两端报告各自的 7 个源码哈希均等于该候选的原始 Git blob，另外核对了工作流源码。

两端原始编译状态均为 `PASS_NATIVE_KEYCHAIN_COMPILE_INSPECT_ONLY`。复核从候选 Git blobs 隔离导入 `validateProcessLifecycleProbe`（含已登记后代与生产清理校验）及 `validateMemoryAccessProbe`，全部通过。独立复核仅运行纯验证器与文件哈希检查，未执行原生程序、产品、测试或 CI。

- ARM：直接子进程 PID 1356；已登记父/子进程为 1361/1362；脱离父进程的清理树为 worker 1373 → app 1374 → renderer 1375。
- Intel：直接子进程 PID 2545；已登记父/子进程为 2551/2552；清理树为 worker 2565 → app 2567 → renderer 2568。

直接 Popen 路径在两端都实际进行了 1 次复查。首次原生查询为 BSD `bytes=0, errno=3, killResult=0`，首次 UNKNOWN 及其输出摘要完整保留。复查由本实例持有的准确 Popen 从未退出转为返回 37 授权，最终查询同时满足 `killResult=-1, killErrno=3`，证明真实 ESRCH 消失。kqueue 退出事件发生在首次查询前、回收前。

已登记后代路径在两端都实际进行了 1 次复查。后代先登记，父进程始终保持完整身份；首次 BSD UNKNOWN 后，仅由准确父进程回收该子进程并确认返回 37。复查前后父进程身份相同、children 为空，子进程第二次和最终原生查询均确认 ESRCH。ARM 实际复查耗时约 12.899ms，Intel 约 40.597ms；原始单调时钟记录满足原截止时间和额外最多 1s 的限制。

清理探针在两端都保存了真实的两次稳定三节点遍历。worker 与 app 各为自身进程组组长，renderer 属于 app 组。worker 通过固定 Popen 的 EOF 退出后，app 仍存活且 PPID 变为 1，核心身份保持不变。随后实际调用 `Lease.stop_actors(journal, True)`，只向登记的 renderer、app 各发送一次 SIGTERM。最终信号引用原生调用索引 13 和 17，六个身份字段完全对应；app 的旧父进程已在紧邻的索引 16 原生查询中确认 ESRCH。

每端清理报告包含 33 次完整 process 输出和 2 次进程组观察；全部 process 原始 stdout/stderr 的长度与 SHA-256 均独立复算。三个登记进程最终全部原生确认消失，两个进程组的完整解析结果为空，清理诊断为 `actors-stopped`。候选源码先建立生产清理成功及最终消失结论，再进入独立 `private-EOF-only` 收尾；该收尾不能升级生产失败。原始信号记录不带时间戳，以上顺序来自原始调用索引和绑定源码。

双端完整 lifecycle stdout 分别为 38205、38081 字节，从原始结构重建后同时匹配原报告的长度与 SHA-256。直接路径与后代路径的相关原生诊断输出也逐项重建并匹配长度和哈希。两端登记后代与清理树的 journal 根据报告及准确序列化源码重建，均匹配记录的 SHA-256；产物未提供独立 journal 文件或其原始长度。

证据限制：两次 `owned-groups` 调用保存了完整 `ps` 输出的长度、SHA-256、解析成功标记与匹配进程，未保存原始 `ps` stdout，因此无法离线复算完整列表哈希。ZIP 也不含 helper 二进制；helper 哈希属于绑定源码的运行时前后镜像哈希证据，不能称为离线二进制检查。内存 ACL 检查和只读 Keychain 元数据观察没有创建 Keychain、改配置或读取条目。此前 Intel 后代查询失败及 ARM 生产清理失败的根因仍未证明，原始失败状态不变。

可在已含上述候选的仓库中使用 Python 3 与 Node 22.23.5 重放纯复核。路径参数使用本机实际值：

```text
python <本运行证据目录>/review-originals.py --source-repository <候选源码仓库> --node <Node22.23.5可执行文件>
```

复核程序验证原始文件、Git blobs 和两个纯验证模块，不运行原生探针。详细哈希、完整身份、原始单调时钟和验证项见 `review.json`；原始证据分别位于 `darwin-arm64/compile.json`、`darwin-x64/compile.json` 和 `actions-ui-final.json`。
