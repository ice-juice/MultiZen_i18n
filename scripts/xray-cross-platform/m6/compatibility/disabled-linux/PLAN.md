# Linux B → D → B 的准备和执行边界

状态：已授权实现，原生验收待执行。现有 Linux A-B-A-B 已在 47186164314 两架构原生通过；本模块不改它的八步账本或 mounted 六步账本。

D 准备放在 M5 prepare 已锁定 private Electron/helper 之后、desktop session 之前。此时只有当前 B 源码，不能要求不存在的 B 产品包。独立对象库保留当前验证 commit 为 D 唯一 parent，仅修改本 target 的 XrayReleasePolicy 声明，随后通过 D checkout 的原统一 package entry 正常构建 AppImage（不使用 --dir、保留默认 publish 配置，但始终 --publish never）。测试使用该正常构建的 unpacked 包，原 app-update.yml 与实际 B 配对校验，版本从实际 B/D 动态等同。准备报告只声明包、源码、ABI/helper 和 protected native inputs 验证，candidate B package 为 NOT_REQUIRED，runtime/compatibility 均 NOT_EXECUTED；D AppImage 的存在不代表挂载或安装验收。

准备预算单独限制 3000 秒。版本锁安装、Electron 下载、统一打包、helper 配置和 ABI 读取都在这一绝对截止时间内。source refs、原始 tracked files、protected native 文件以及 M5 private inputs 必须保持不变；D 没有 GUI、safeStorage、AppArmor 或流量通过声明。

同一私有 session 中，先等待 M5 unpacked、AppImage 双浏览器和 A-B-A-B 全部完成并清理。此后准入实际同轮 B 包与原 D 包，验证版本、core/source 锁、完整 inventory、D 唯一 policy 差异、helper 和同 prepared/session。不能等待尚未关闭的外层 session；最后继续由既有 M5 外层证明正常 keyring/dbus 关闭。

B1 创建并保存加密凭据、enabled/off 实例和四类引用，四类真实请求成功；D 保留 enabled/reference/ciphertext，明确拒绝三条 Xray 相关路由并测得零流量，普通认证路线成功，额外 enable(off) 失败后 off 仍 disabled 且没有运行时；B2 无凭据重写地恢复并再次四路认证。总计 9 次真实成功、3 次策略拒绝，共用一个新 userData 和同 UID/HOME/XDG/session。

运行预算独立增加 `3×(180+60)+120+90+70=1000` 秒，job 运行增量向上取整为 17 分钟；D 的 50 分钟准备预算另外计入 job。root worker 为固定 B1/D/B2 六次 add/remove，每次精确绑定本任务 B 或 D Electron 路径和独立 profile 前缀 `multizen-xray-m6-disabled-`。native-userns 路线无 root worker；所有路径继续独立 PID/start、namespace、目标端口 /proc 证明和完整 actor 清理。

实现主体在本目录。按 root 审定，唯一共享改动是在原 Coordinator 抽出五个保持原默认值的内部方法：harness_command、read_runtime_report、check_runtime_report、validate_ledger、snapshot_inputs。D 继承完整 execute/finally、save/actor/cleanup 和非 admit 操作，仅另设固定 init/admit 和上述内部入口；Node 继续使用原 Linux inherited channel/launch，业务断言复用共享 disabled/runtime-contract。root 使用冻结的原 NativeOps、ABAB admission 和本目录固定合同/state/policy，不导入可变工作树。

未来 root hook：A-B-A-B 返回 0 后调用本目录 `ci.py.run_in_session(runner)`；session budget 和环境白名单加入独立显式开关；workflow 先执行 D prepare 再进入原 session。release/workflow/原 Linux 模块不由本工作包修改。
