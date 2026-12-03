# Windows 档案解压与 Unicode 路径

CI `47053421327` 首先暴露 GNU tar 的盘符误判：工作流的 Bash PATH 优先选择 GNU tar，把 `D:` 视作远端主机。固定使用 `SystemRoot/System32/tar.exe` 后，CI `47057278265` 的英文 Windows runner 又暴露系统 tar 的 ANSI argv：中文 archive 参数变为 `??`。本地中文 ACP 的成功不能覆盖此差异。

最终生产实现同时避开这两个入口：Node 通过 Windows Unicode 文件 API 只读打开 archive，将现有文件句柄继承为 tar 的标准输入；解压目录通过 `CreateProcessW` 的独立 cwd 参数传入。tar 命令参数严格只有 `-xf -` 或 `-xzf -`，均为 ASCII，不包含盘符、archive 路径或 `-C` 目录。没有 shell、locale 修改、临时 archive 转码或额外依赖。

没有采用普通 stdin 管道的原因来自本地真实小档案诊断：同一系统 bsdtar `3.7.7`，ZIP 通过 Python/Node pipe 输入均以 `tar.exe: (null)` 失败，而只读文件句柄 stdin 成功；tar.gz 两种输入均成功。只读文件句柄保留 ZIP 解压所需的 seek 能力，统一用于两种格式。

提取器限制执行时间，保留有界 stderr 和文件/流/子进程错误，只能终止本次 spawn 返回的进程。成功要求退出码 0，并检查输入文件的大小与修改时间没有变化；该检查不冒充内容 hash。既有生产下载的官方 SHA-256 校验仍先于解压执行。若进程退出无法确认，明确返回 cleanup failure，bootstrap 不删除或复用仍可能被提取器占用的 partial 文件。

CI `47065343804` 在 fixture 生成阶段遇到 Windows 系统 tar 写 ZIP 时的 native access violation（3221225477），当时尚未执行有效档案的提取。为避免生成器依赖被测原生工具，`tiny-archive-fixtures.mjs` 现在只用 Node 标准库生成确定性 ZIP（UTF-8 名称、deflate、CRC-32、中央目录）和 PAX UTF-8 tar.gz 小档案；不再调用 tar 的创建功能，也没有新增依赖。

`windows-archive.test.mjs` 仍使用真实系统 tar 解压，先由 Node 将 archive 重命名到中文空格路径。测试在污染 PATH 下解压 ZIP/tar.gz，断言实际参数数组无 Unicode/盘符，逐字节比较原 archive 解压前后内容及所有输出文件；另验证损坏 ZIP/TGZ 和缺失输入失败并确认任务进程清理。证据 `product/evidence/windows-system-tar.json` 同时绑定生成器源码 hash，并声明系统 tar 创建调用次数为 0。这项修改仅替换测试输入生成方式，没有跳过或替代原生提取测试。

本地通过代表此机制在当前系统 tar 上可用；英文 Windows runner 的完整验证必须以修复后 CI 为准。当前未在本机下载浏览器包、启动 MultiZen 或安装产品，也没有改变系统 locale/ACP。
