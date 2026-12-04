# M0 POSIX 进程监管探针

本目录只验证进程监管机制，不是生产宿主实现。它启动指定的真实 Xray，配置为 IPv4 回环 SOCKS + blackhole 出口，不使用用户节点、浏览器环境、系统代理或凭据。

## 运行

在原生 macOS/Linux（已有 C11 编译器、Python 3）运行：

```sh
python3 scripts/xray-cross-platform/m0/process-host/run_probe.py \
  --core '<已核验的本平台 Xray 路径>' \
  --expected-sha256 '<官方资产证据记录的解压后二进制摘要>' \
  --output '<本次报告路径>/process-host.json' \
  --iterations 20
```

不依赖 Node、npm、lsof 或系统级安装。编译器默认为 `cc`，可通过 `--compiler` 指定绝对路径。生成文件位于本目录忽略的 `.runtime/run-<随机值>/`；报告使用明确的 `--output`。

Windows 可用 `--wsl-distro <已存在的发行版>`，core/output 参数使用 Windows 路径，compiler 使用该发行版中的路径。`prepare_compiler.py` 可下载到私有 `.runtime/` 的固定 Zig 0.15.2 Linux 编译器；下载校验官方发布索引的固定摘要，不安装系统包，也不修改项目正式工具链。

## 已实现的验证

- Linux：host 自身通过 PDEATHSIG/SIGTERM 和管道 EOF 观察应用；Xray 在 exec 前设置 PDEATHSIG/SIGKILL，设置后检查父 PID；私有 gate 控制实际启动。
- macOS：使用 `kqueue/NOTE_EXIT` 的独立 guardian 在 gate 打开前完成监测；宿主监测 guardian。guardian 不读取配置，并关闭继承的配置和应用输入描述符。
- Linux 通过 socket inode + `/proc/<pid>/net/tcp` 确认监听属于 core；macOS 通过 `libproc` 的 socket fd 信息确认 PID、IPv4 回环地址和端口。
- ready 后必须完成真实 SOCKS5 `05 00` 握手，再注入故障；只杀 PID 与启动身份匹配的本次进程。
- 占用端口场景要求配置实际送达、宿主拒绝 ready、外来监听仍归原进程；其他场景要求故障实际投递成功，不能以自然早退充当强杀成功。
- Linux 的 13 类场景、macOS 的 19 类场景各重复指定次数，覆盖父监测建立前、子进程父死亡保护前、gate 等待、配置输入中和 ready 后。macOS 额外覆盖 guardian 初始化及就绪前/后单独死亡。
- 每条记录包含应用/宿主/core 的 PID、启动身份、ready、监听归属、SOCKS 握手、清理耗时、端口释放与外来监听保留。guardian 身份单独记录。

测试用父进程是本探针，而非 Electron。Linux 中探针控制器启用仅作用于自身的 child-subreaper 以回收强杀后被重新托管的测试子进程；不改变系统服务配置。

## 证据边界及实施建议

本地可用 Linux 是 WSL2 中的 Alpine 3.24.3/musl/x86_64。它可以证明实际 Linux 内核和固定静态 Xray 的进程行为，不能代表 Ubuntu/glibc、桌面密钥服务、AppImage、签名、双浏览器或打包 Electron 验收。macOS 必须由本次原生 CI 执行，不能以源代码存在推定通过。

1. 在父死亡保护建立前故意保留 200ms 窗口，验证 host 被强杀后 child 的父 PID 重检与 gate EOF；这一人工延迟不能当作正常运行性能。
2. 单个进程故障后回收上限仍建议保留 5 秒。报告中的毫秒值是本次环境的观测，不是所有设备的性能保证。
3. 后续生产宿主必须保留输入字节上限、所有权就绪、明确的守护握手与有界清理，不直接把探针的测试事件 stdout 协议用于产品。
4. PDEATHSIG 主要保护直接子进程；macOS guardian 仍是用户态独立进程。两者都不证明任意孙进程或同时杀死应用与所有监管进程的回收。
5. 这里验证的是实际 core 的受控 SOCKS 入口；VLESS/REALITY、业务租约、更新下载、凭据安全及包内签名仍由后续阶段分别验收。
6. PID 与启动身份校验减少误杀风险，但读取身份与发送信号不是原子操作；本探针没有通过实际 PID 复用制造 TOCTOU 场景，不宣称已证明 PID 复用安全。宿主继承测试控制器环境，未注入凭据 canary，也不证明生产宿主的环境白名单。
7. runner 核对精确的场景/阶段/迭代集合、重复项和汇总计数。编译失败会生成 FAIL 报告；执行超时先根据控制器 PID/启动身份请求协作清理，并记录结果，不把仅结束 WSL 包装进程视为完成原生清理。

## 独立 SO_REUSEPORT 风险观察

`run_reuse_probe.py` 使用相同的 core/output/compiler 参数（默认 5 次），但运行独立的 `reuse_port_probe.c`，不会修改生命周期探针的端口重绑定策略。

控制器建立 `SO_REUSEADDR + SO_REUSEPORT` 监听，明确设置 FD_CLOEXEC；Xray child 在 exec 前再次关闭该 fd 并回传确认。Linux 必须观察到两个 PID 各自拥有的不同 LISTEN socket inode 才记录 co-bind。随后只终止本次 core，确认原 fixture inode 保持、监听可接受连接；夹具所有者在全部保留断言完成后正常关闭自己的资源，不向其发送终止信号。

`measurementResult: PASS` 表示观察流程可靠，**不表示排他监听需求通过**。`coBindObserved: true` 是需要收敛的风险证据；当前真实 Linux core 的 5 次观察均出现并存，详见独立报告 `linux-x64-reuse-port.json`。
