# M6 Windows 禁用策略包 D：独立准备契约

本目录从同一 Windows product job 已验收、已绑定的完整 B 生成完整 D，仅准备包，不执行 B→D→B。当前没有接入 workflow，也没有运行产品构建或运行时验收。

D 的唯一声明差异是 `apps/desktop/src/main/xray/XrayReleasePolicy.ts`：把唯一的空 `XRAY_DISABLED_PLATFORMS` 改为 `["win32-x64"]`。D 保留 B 的版本、appId、应用代码、统一打包入口、core pin 和 host 源码。C# host 独立编译结果不要求与 B 二进制哈希相同，但须通过正常完整性清单校验。

## 准备流程

1. 读回同 job `windows-roundtrip/admission.json`、已绑定 B、原 M4 全部收据；验证完整 M4 gate、实际 NSIS 安装后的 B 和 run/attempt/commit。复核原安装包 SHA256，并用既有只读完整目录算法校验 B 的安装目录。
2. 冻结 B 的 HEAD、符号引用、所有 refs、全部已跟踪文件的 Git blob/模式/物理字节，以及全部物理 `.node` 文件。B 的已跟踪源码必须干净。
3. 在 `RUNNER_TEMP` 新建短路径和归属标记，以 B 相同的对象格式初始化独立 Git 仓库，仅从本地 B fetch 精确提交。不配置 remote，不使用 alternates、符号链接、硬链接。只复制安全的换行设置，并逐文件检查私有 B 的实际源码字节与原 B 一致。
4. 保留换行和其他字节，精确修改唯一策略声明。用 `commit-tree -p B` 生成独立 D 提交。验证仅一个父提交 B，仅一个普通文件差异，文件模式不变。记录 B/D commit/tree、diff SHA256、策略前后 SHA256 和完整 D 源码清单。
5. 只在私有 D 安装 B 的锁定依赖并准备 Electron 33.4.11；执行未改动的 `entry.mjs package --target win32-x64 --dir --publish never`。不接受跳过构建、预打包替换、环境变量禁用策略、假版本或损坏资源。
6. 验证完整 schema2 资源和真实打包主程序、entry/package/native-rebuild/native-guard 收据。运行时 manifest 的 `sourceCommit` 必须为 D，不能冒称 B。回验 B 与私有 D 的源码、Git 和原生模块约束，以及 B 的完整安装目录。

唯一成功状态为 `PASS_DECLARED_DISABLED_PACKAGE_PREPARATION`，且 `runtimeResult`、`compatibilityResult` 均为 `NOT_EXECUTED`。任何准备错误都写 FAIL，不发布包、不安装、不启动应用、不读取用户 userData。私有目录随一次性托管 runner 销毁，准备器不做递归删除。

## 执行方式

仅在已完成同 job B admission 的 GitHub 托管原生 Windows x64 runner、Node 22.23.5 中运行：

```text
node scripts/xray-cross-platform/m6/compatibility/disabled/prepare-windows.mjs
```

默认写入本目录 `evidence/windows/preparation.json`、`original-b.json`、B 前后完整安装目录摘要、有界命令日志和 `source-diff.patch`。`--yarn-cli` 可指向现有 Corepack Yarn CLI，但读回的版本必须为 4.5.0；`--output` 必须位于本目录。该入口故意没有自建 B、绕过 admission、指定其他策略或伪造 D sourceCommit 的参数。

小型来源测试（不构建产品）：

```text
node --test scripts/xray-cross-platform/m6/compatibility/disabled/source-variant.test.mjs
```

## 后续 B→D→B 运行验收，尚未执行

复用独立、新建、由 B 创建的同一 userData；不修改数据库、不重置状态。前后两个精确 B 各完成 Xray、chain、app、ordinary 四条真实认证请求。D 显式拒绝三条已选 Xray 路由且受控源站命中为零，ordinary 认证代理仍成功。共 12 个公开探针，即 9 次真实成功和 3 次明确拒绝。

capabilities/preflight/enable/restore 须执行 `XRAY_PLATFORM_DISABLED` 约束；已启用意图、节点、修订、已选引用和加密凭据必须保留。恢复 B 后原 VLESS 与普通代理凭据须继续完成真实请求。超时、未知动作结果、零流量本身均不能当作明确拒绝。每阶段保持独立 PID、启动时间及端口见证和严格退出清理。
