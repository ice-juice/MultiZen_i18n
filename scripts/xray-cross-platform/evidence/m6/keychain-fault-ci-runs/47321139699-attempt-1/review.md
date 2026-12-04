# a175 KF01：ARM 原故障通过，Intel 正常前置失败

[run 47321139699 attempt 1](https://github.com/ice-juice/MultiZen_i18n/actions/runs/47321139699) 最终 Failure36m32s，源码 `a17515d55731f78e006797ef976af0bc50749698e0f9ea1a0d56eb051e893491`，前置正常 run `47315651996`。

ARM 首次 case 与恢复原件均通过；原生产 decoder 接受 ZIP，case/collection 双重算一致。仅 owner 收到一次 SIGKILL，完整固定见证、20 个登记 actor 和 20 个组、原配置恢复与私有 Keychain 删除均通过；fixture 保持原 `RUNNING`。96 份条目原字节、411 条源码及 40 个执行模块均核验。

Intel 本 job 的正常 A probe 尚未完成时，已观测 Renderer 的身份查询返回 UNKNOWN，正常 gate 失败、故障步骤跳过。之后独立恢复通过不能改变本轮失败；另一次直接子进程回收重查成功也不能替代失败的后代查询。见[原件复核](darwin-x64/normal-precondition/review.md)。

两个目标均保留原始证据，结论分别记录。整轮不具备 K3 准入资格，没有重新运行、混用 attempt 或把恢复 PASS 改为原故障 PASS。
