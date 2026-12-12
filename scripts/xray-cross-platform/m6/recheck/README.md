# KF02 继续验证

本次基线为 `fix/m6-kf02-recheck` 的 `995f7153f19834f12bc9baa06a8beed4d2da50aa00aef73681aab8e7db08dc9e`。本地工作区独立于仍有未提交修改的开发目录。

## 原件复核

[KF02 run 48680946501](https://github.com/ice-juice/MultiZen_i18n/actions/runs/48680946501) 整轮失败。6 份 ZIP 经公开下载入口取得，其 SHA-256 与 GitHub Actions 页面一致。原 ZIP、解压原件和页面快照保存在本工作区 `.cache/m6-kf02-48680946501/`；本目录 `evidence/` 保留下载清单和关键原始报告。

- ARM64：独立 metadata reducer 重新解码两个正常 K2a ZIP、配置 plist、身份过渡链、检查点、实际 SIGKILL 和恢复原件，得到 `PASS_RECOVERY_VERIFIED`。457 个源码摘要逐项匹配上述提交；独立恢复确认全部登记 actor 缺失、登记进程组为空、钥匙串恢复与删除完成。仅限这一次原候选的 KF02，不授予业务或发行资格。
- Intel：实际 D 包源码准备在 `git checkout --detach <基线SHA>` 失败，尚未执行本 job 正常 K2a 或 KF02。原始 preparation 报告、CI 日志均未保存 Git 的退出码、信号或 stderr，因此不能认定具体原因是超时、磁盘或文件系统问题。原轮失败保持不变。

## 修复

- 删除把 `proc_pidinfo=ESRCH`、但 `kill(pid, 0)=0` 的失败诊断当作“已退出”的清理分支。身份未知继续失败，不发送信号，不允许把清理记为完成。
- 登记后代和父进程仅在精确临时失败模式下做有限只读重查。三个阶段各最多 5 次，共用原期限和额外最多 1 秒；每次重新核对配置、helper 和登记身份。只有原生成功返回且 `kill(0)=-1/ESRCH` 才证明缺失。最终父快照仍列出目标 PID 时拒绝，不假定 PID 复用。无关 helper 增减可以接受。
- 保存全部有限重查观测及清理诊断中的副本，保留最初失败。未知结果、额外输出、非预期退出码和缺少原生缺失证明都不能变为通过。
- Mac 完整源码 checkout 使用独立 300 秒预算；其他 Git 操作默认仍为 60 秒。失败报告新增 Git 退出码、信号、是否终止、输出长度/摘要及有限 stderr。完整 B/D 源码比较、原 B 不变和独立对象库检查继续执行。预算调整不是对历史根因的确认。

## 本地检查

固定 Node `22.23.5`：Keychain、Mac D 和共享 Git 来源检查共 142 项通过。Python POSIX 目录共 124 项：123 通过、1 项 POSIX 专用检查在 Windows 跳过。日志位于 `.cache/m6-node-local.log`、`.cache/m6-python-local.log`。这些检查不替代 Mac 原生验收。

## 后续门禁

冻结同一新提交，依次完成双架构 SDK/真实进程探针、正常 K2a 与独立恢复、KF01–KF04 首次故障运行及原件复核，最后进入 K3。正常产品路径可以并行验证 Windows/Linux，但旧提交的通过不能授予新提交资格。macOS 13、正式签名/公证和最终发行资格继续分别保留。

## 7493b9a 原生复测与新增修复

[产品 run 49001579759](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49001579759) 的两个 Mac SDK/真实进程探针原件均已下载、核对 Actions ZIP 摘要并独立复算，7 个源码路径均绑定 `7493b9a2753b1f009dc3372e55cee938973ad4aa224040140906f85be4943674`。此结果只授予该候选的探针范围；正常 K2a 尚未完成复核。

该轮 Windows 完整 M4 与 A→B→A 已通过，但归档测试把 `windows-archive-node22.json` 和 `windows-system-tar.json` 写回已提交的历史证据目录，使 D 来源检查拒绝脏工作树。归档测试现将 CI 报告放入已由工作流收集的 `evidence/m4/product-ci/win32-x64/`，本地报告放入忽略的 `.runtime/`。18 项真实归档检查通过，历史报告摘要不变；不通过放宽源码干净检查解决。

[Linux run 49001750970](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49001750970) 两架构均完成 D 准备，但 collector 拒绝 `Only bounded original evidence files`，后续桌面会话尚未执行。生产者按紧凑 JSON 预检 8 MiB，实际 receipt 写入缩进 JSON，存在确定的大小判定差异；历史错误未保留具体违规文件，不能将重现场景当作历史文件的实际测量。

修复统一为紧凑 JSON 写入并在实际序列化后检查字节数，保留全部原始字段和 8 MiB 上限；其他 receipt 调用默认格式不变。新增 23,000 条完整清单端到端测试：缩进格式超过上限、紧凑格式通过，超限重写保留旧原件，collector 逐字节保留清单，短报告重写正确截断。collector 新错误包含具体文件名、字节数和链接数，避免再次丢失定位信息。

追加本地回归：Linux D 17 项、原生模块隔离 5 项、打包契约 11 项、Windows 归档 18 项通过。隔离测试首次因新工作区缺少输出父目录失败，创建其规定的 `apps/desktop/release/` 后 5 项重跑通过；原失败日志保留。上述修复改变候选，最终资格必须重新取得同源原生收据。
