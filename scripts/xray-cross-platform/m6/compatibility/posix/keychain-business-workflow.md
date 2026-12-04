# K3 同源前置准入与业务证据

状态：本地实现和回归完成，尚未取得原生 K3 通过。普通验证分支保持 `gate`。macOS 13 保留目标并暂列实机待验；Developer ID、公证和原用户登录钥匙串迁移单独验收。

先在包含完整执行器、工作流和聚合器的同一候选 SHA 上取得两架构正常 K2a，再逐项运行 KF01、KF02、KF03、KF04。每项必须保留两个 Mac 的原始执行、独立恢复、采集和最终门禁成功；恢复未知或事后清理成功不能改写原执行失败。

隔离开发期间，创建指向该同一 SHA 的 `ci/xray-keychain-business/<K2a run>/<KF01 run>/<KF02 run>/<KF03 run>/<KF04 run>` 分支启动业务验证。五个 ID 必须为互不相同的正整数，故障顺序固定。更新或删除已有分支不执行；wrapper 与 reusable product 流程都核对输入。无需提前合入 main。源码改变后必须重新取得全部同源前置。

业务流程只使用两个 Mac runner。只读 intake 验证本仓库、完整源码、固定工作流、分支、run/attempt、原始 job/step 结果及两架构原件。`GH_TOKEN` 仅传给 intake；后续本机核验和 Keychain 执行不接收该凭据。接收 2 份正常 K2a ZIP 和 8 份故障 ZIP，总下载不超过 512 MiB；各原件还受独立大小、解压和 JSON/XML 限制。

准入成功后只执行一次新建的 `fixture-ci business`，由它在同一私有 lease 内完成正常访问检查和 ABAB/BDB。不在同 job 先跑独立 gate 再复用目录。之后执行独立恢复、原业务门禁和新的 closure；所有结果成功才能保留业务发行收据。

新增 artifact `xray-m6-keychain-business-admission-<target>-<attempt>` 只保留 admission、closure、10 份元数据 ZIP 和 18 份身份过渡原件。closure 重新验证正常/故障前置、当前业务 proof 与完整创建链，不能仅信任保存的 PASS 字段。发行收据用独立 `macKeychainClosure` 引用保存这些原始字节，保留既有业务 proof 结构。聚合器根据候选的规范源码清单决定是否必须提供 closure，删掉收据字段不能降低要求。

本地已验证固定 Node 22 下 95 项 Keychain 测试，以及 Python 67 项通过、1 项仅 POSIX 适用而在 Windows 跳过。发行适配器另有 83 项回归（1 项历史证据条件跳过）及 7 项原包保留测试。这些结果不代表原生 K2/K3 已通过；执行、故障恢复及最终五平台同源汇总仍依赖 CI 原件。
