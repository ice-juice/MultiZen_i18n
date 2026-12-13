# K3 同源前置准入与业务证据

状态：候选 `d2c7490555a1dac2edc1a35ac720f1e2b745b2f2182ce189ea14dd8f41ef023a` 已取得双 Mac 原生 K3 及完整收据独立通过，[run 49161218515](https://github.com/ice-juice/MultiZen_i18n/actions/runs/49161218515) 为 Success（48 分 42 秒）。同源码五平台独立汇总通过，详见[最终审计](../../recheck/evidence/d2c74905-five-target-acceptance.json)。普通验证分支保持 `gate`。macOS 13 保留目标并暂列实机待验；Developer ID、公证、首次系统项创建和原用户登录钥匙串迁移单独验收，未授予发行资格。

本轮固定前置依序为正常 `49149800026`、KF01 `49154528430`、KF02 `49154528270`、KF03 `49154528210`、KF04 `49154528653`，均同源码且保留 attempt 1。每架构实际 ABAB/BDB 为 4/3 阶段，18 份业务审计、7 份密文、10 份前置 ZIP 和 18 份身份链原件均独立复核。最初正常 run 的 ARM 容量取消与旧候选业务失败仍保留；本轮文档提交不替代受测 SHA。

先在包含完整执行器、工作流和聚合器的同一候选 SHA 上取得两架构正常 K2a，再逐项运行 KF01、KF02、KF03、KF04。每项必须保留两个 Mac 的原始执行、独立恢复、采集和最终门禁成功；恢复未知或事后清理成功不能改写原执行失败。

隔离开发期间，创建指向该同一 SHA 的 `ci/xray-keychain-business/<K2a run>/<KF01 run>/<KF02 run>/<KF03 run>/<KF04 run>` 分支启动业务验证。五个 ID 必须为互不相同的正整数，故障顺序固定。更新或删除已有分支不执行；wrapper 与 reusable product 流程都核对输入。无需提前合入 main。源码改变后必须重新取得全部同源前置。

业务流程只使用两个 Mac runner。只读 intake 验证本仓库、完整源码、固定工作流、分支、run/attempt、原始 job/step 结果及两架构原件。`GH_TOKEN` 仅传给 intake；后续本机核验和 Keychain 执行不接收该凭据。接收 2 份正常 K2a ZIP 和 8 份故障 ZIP，总下载不超过 512 MiB；各原件还受独立大小、解压和 JSON/XML 限制。

准入成功后只执行一次新建的 `fixture-ci business`，由它在同一私有 lease 内完成正常访问检查和 ABAB/BDB。不在同 job 先跑独立 gate 再复用目录。之后执行独立恢复、原业务门禁和新的 closure；所有结果成功才能保留业务发行收据。

新增 artifact `xray-m6-keychain-business-admission-<target>-<attempt>` 只保留 admission、closure、10 份元数据 ZIP 和 18 份身份过渡原件。closure 重新验证正常/故障前置、当前业务 proof 与完整创建链，不能仅信任保存的 PASS 字段。发行收据用独立 `macKeychainClosure` 引用保存这些原始字节，保留既有业务 proof 结构。聚合器根据候选的规范源码清单决定是否必须提供 closure，删掉收据字段不能降低要求。

初始实现的本地记录为固定 Node 22 下 95 项 Keychain 测试、Python 67 项通过且 1 项仅 POSIX 适用而跳过、发行适配器 83 项回归（1 项历史证据条件跳过）及 7 项原包保留测试。后续修复和完整本地回归见[继续验证记录](../../recheck/README.md)。这些本地检查不授予原生资格；当前 K2/K3 和五平台结论来自上文同源码官方原件及独立复算。
