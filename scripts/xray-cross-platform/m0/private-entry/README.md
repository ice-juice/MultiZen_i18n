# M0 私有 UDS 与独占 TCP 入口可行性探针

背景：官方 Xray 的 TCP listener 默认启用 SO_REUSEPORT，不能只凭“自身 PID 持有端口”排除其他同配置 listener 共绑。本探针验证另一条路线：官方 Xray 仅监听任务私有 Unix Domain Socket，由独立 TCP relay 使用 `SO_REUSEADDR=1 / SO_REUSEPORT=0` 持有应用回环入口。

这里只提供 Python 可行性探针，**不是原生生产宿主，也不是完整父死亡/guardian/崩溃窗口验收**。既有 C 进程监管实验独立保留，M2 需要集成原生 relay 后重新验证生命周期和 FD 继承。

## 运行

依赖只有 Python 3.9+ 标准库和已验证的本机架构官方 Xray。macOS 另读取本机 Xcode CLI SDK 的 `sys/un.h`，执行 `/usr/bin/xcrun --show-sdk-path` 定位；不下载、修改或编译系统组件。

```sh
python3 scripts/xray-cross-platform/m0/private-entry/run.py \
  --core .xiaojiu/xray-cross-platform/assets/linux-x64/xray \
  --expected-sha256 e87bce586acdb9136aa5b1f1d9c8db9f1ea1d145b6d86368c7f6f662f9f6a66d \
  --output scripts/xray-cross-platform/evidence/ci/linux-x64/private-entry.json \
  --iterations 5
```

其他平台从 `scripts/xray-cross-platform/m0/asset-lock.json` 取对应平台的 `upstreamExecutableSha256`，不能使用另一架构摘要。结果 0 表示 `PASS_PRIVATE_ENTRY_FEASIBILITY`，2 表示失败或 NOT_RUN；Windows 明确 NOT_RUN，不执行 core。

## 每轮五项检查

1. 在 `/tmp` 创建全新 0700 短目录，Xray SOCKS 入站使用绝对 `c.sock,0600`、省略 port；检查 socket 类型、属主、0600，以及直接 UDS SOCKS 问候。
2. 经独占 TCP relay 执行真实 SOCKS CONNECT，仅访问本探针的回环 TCP 服务，发送包含所有字节值和 UTF-8 的二进制负载，验证分块响应逐字节一致。
3. 客户端请求方向 half-close 后，受控目标必须观察 EOF，随后仍能经相反方向返回摘要；响应 FIN 也必须传递。
4. 外来 fixture 使用 `SO_REUSEADDR=1 / SO_REUSEPORT=1` 先监听：relay 必须以 EADDRINUSE 拒绝，原 listener 仍能返回验证标记。
5. relay 先就绪：另一个未经修改、使用默认 TCP socket 选项的官方 Xray 必须因 address-in-use 退出；原 relay 随后仍完成完整 SOCKS 数据往返。

默认 5 轮共 25 个场景。报告验证场景集合/唯一性、每轮精确清理以及本进程 FD 数无增长，不通过缩减场景数凑成 PASS。FD 的 before/after 必须都实际观测为整数且 after 不大于 before；未观测时标记 `NOT_VERIFIED`、`noGrowth=null` 并使总结果 FAIL，不能把未知算成通过。首次原生 CI 结果仍须审阅，语法检查不等于真实可行性通过。

## 私有连接身份与所有权

- Linux 使用 `SO_PEERCRED` 的 12 字节 `pid:int32, uid:uint32, gid:uint32`。
- macOS 先读取本机 SDK 验证 `SOL_LOCAL=0` 和 `LOCAL_PEERPID=2`，PID 取 4 字节 `pid_t`；UID/GID 通过标准库 ctypes 调用系统 `getpeereid`，不猜测 xucred 布局。
- 每条 UDS 连接均先检查 peer PID 等于这轮刚创建且仍存活的 Xray 进程、UID 等于当前用户，然后才转发任何 TCP 字节。单独检查一次 ready 不能替代这一步。
- 官方 core 字节在运行前后核对固定摘要；配置只含无凭据的本机 SOCKS/freedom fixture，经 stdin 传递，没有公网节点、UUID、用户环境或全局网络设置。
- 每轮拥有自己的 core、relay socket、目标 socket、线程及全新目录。finally 先关 relay/所有连接，再终止并 reap 自己创建的 core，最后只清理本轮已知 socket/lock 文件与目录。失败会记录清理缺口，不对外部进程按名称操作。

源代码依据见 [UDS 决策输入](../assets-signing/private-uds-decision-input.md)；后续原生 FD 与 guardian 顺序约束见 [原生接入评审](../process-host/private-entry-native-review.md)。特别是原生 host 必须避免 TCP listener 被 core/guardian 继承，ready 中 TCP 监听者也将是 host 而非 core；这些不能由本 Python 探针代验。

## 明确未覆盖，须由 M2 闭合

- 没有强制小 socket buffer 或 slow-reader 场景，不能宣称背压已经验证。
- 每连接 PID/UID 拒绝逻辑已实现，但没有注入错误 peer 的负例。
- Python relay 没有 core-exit watcher。core 死亡后的新 UDS 连接会被拒绝，但 TCP listener 本身不会自动关闭；不能宣称 core 死亡立即关闭入口已验收。
- 当前只测客户端先 half-close 的场景，没有测服务端先 half-close 后客户端继续长时间上传。原生双向转发必须独立覆盖这一语义。

若首次原生半关闭检查失败，应补充直接连接同一 Xray UDS 的对照，再区分 relay 缺陷与 core 行为限制；保留现有断言及失败结果，不提前删掉验收条件。

## 当前证据

本地仅完成 Python 语法检查和 [Windows 非 POSIX 拒绝结果](../../evidence/m0/private-entry/windows-not-run.json)。现有 WSL 没有 Python，没有为此安装系统包。macOS/Linux 的真实 UDS、peer 身份、数据、半关闭和端口排他结果等待 CI 5 原生执行；本目录没有宣称这些项目已经通过。
