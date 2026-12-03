# Windows 档案解压与 Unicode 路径

CI `47053421327` 首先暴露 GNU tar 的盘符误判：工作流的 Bash PATH 优先选择 GNU tar，把 `D:` 视作远端主机。固定使用 `SystemRoot/System32/tar.exe` 后，CI `47057278265` 的英文 Windows runner 又暴露系统 tar 的 ANSI argv：中文 archive 参数变为 `??`。本地中文 ACP 的成功不能覆盖此差异。

CI `47078653445` 进一步证明 Windows tar 在英文系统读取 ZIP 内部 UTF-8 文件名时仍可能报“Archive entry has empty or unreadable filename”。这与外部路径无关；当时循环的 ZIP 首项失败，TGZ 尚未执行，不能据此推断 TGZ 的 PAX 路径也失败。

当前生产实现区分格式：Windows ZIP 使用已有生产依赖 `extract-zip`（yauzl 解析 UTF-8 名称，Node Unicode 文件 API 写入），不产生子进程。TGZ 保留真实 Windows 系统 tar：Node 只读打开 archive，将文件句柄继承为 stdin；解压目录经 `CreateProcessW` 的 cwd 参数传入。TGZ 参数严格只有 ASCII 的 `-xzf -`，不包含盘符或中文路径。没有新增依赖、修改 locale、转码档案或使用 PATH 中的 tar。

此前没有采用普通 stdin 管道的原因来自本地真实小档案诊断：同一系统 bsdtar `3.7.7`，ZIP 通过 Python/Node pipe 输入均以 `tar.exe: (null)` 失败，而只读文件句柄 stdin 在中文本机成功；tar.gz 两种输入均成功。现在 ZIP 已转由真实 ZIP reader 完成，TGZ 继续保留文件句柄通路；不能把当时本地 ZIP 成功当作英文系统兼容证明。

TGZ 提取器限制执行时间，保留有界 stderr 和文件/流/子进程错误，只能终止本次 spawn 返回的进程。成功要求退出码 0。ZIP 完整等待库自身 Promise；它没有可取消接口，因此不使用会提前返回、留下写入任务的独立超时竞赛。ZIP 若在 entry 开始后出错，保守返回 `cleanupConfirmed=false`，bootstrap 保留 partial，不把可能尚未结束的写入当作已清理；尚未开始任何 entry 的格式错误与缺失输入另行区分。两种成功路径都复核输入大小与修改时间；该检查不冒充内容 hash。既有生产下载官方 SHA-256 校验仍先于提取执行。

CI `47065343804` 在 fixture 生成阶段遇到 Windows 系统 tar 写 ZIP 时的 native access violation（3221225477），当时尚未执行有效档案的提取。为避免生成器依赖被测原生工具，`tiny-archive-fixtures.mjs` 现在只用 Node 标准库生成确定性 ZIP（UTF-8 名称、deflate、CRC-32、中央目录）和 PAX UTF-8 tar.gz 小档案；不再调用 tar 的创建功能，也没有新增依赖。

`windows-archive.test.mjs` 先由 Node 将 archive 重命名到中文空格路径，再执行真实 `extract-zip` 与真实系统 tar 两条生产路径，均保留内部中文文件名。污染 PATH 下逐字节比较原 archive 前后内容及输出文件；另验证损坏档案、缺失输入和 entry 开始后的输出冲突。证据 `product/evidence/windows-system-tar.json` 保留文件名以兼容采集位置，成功状态改为 `PASS_WINDOWS_ARCHIVE_EXTRACTION`，明确 ZIP 无子进程、TGZ 有受控子进程，同时绑定生成器源码 hash、声明 tar 创建调用次数为 0。没有跳过 TGZ 的真实原生提取，英文系统结果仍由下一轮 CI 决定。

本地通过代表此机制在当前系统 tar 上可用；英文 Windows runner 的完整验证必须以修复后 CI 为准。当前未在本机下载浏览器包、启动 MultiZen 或安装产品，也没有改变系统 locale/ACP。
