# M6 私有 Keychain fixture：实现交付与最小集成

`KEYCHAIN-FIXTURE-PLAN.md` 第 8 节六项选择已获 root 评审通过。此处交付独立 fixture 与最小接入片段；本文件不表示原生 Keychain 或业务兼容性已经通过。既有 product/release/workflow、roundtrip 与 disabled runner 本轮未由该实现直接修改。

root 已接入下述业务 hooks，并将下一验证候选固定为 `M6_MAC_KEYCHAIN_MODE=gate`：完成真实 A/B/D 构建后，只运行 K2 原生夹具及独立 `recover`。普通账户的 A-B-A-B/B-D-B 不在这一新场景中重复执行；D 的上传名称明确为 preparation，不能据此取得数据兼容性或发布通过。业务模式仍未启用。

## 当前证据

- Windows 上完成纯契约与租约决策测试、JS/Python 语法检查；不代表 macOS 编译、Keychain、PTY、实际恢复或业务循环通过。
- 第一轮原生 SDK 检查：run `47186164575`、`darwin-x64`、macOS 15 / Xcode 16.4，因 `audit` 与系统符号冲突及 `explicit_bzero` 未声明而 FAIL，尚未执行 helper 或任何 Keychain 操作。已将本地函数改为 `audit_private`，使用自有 volatile 字节写入擦除；没有降低 `-Werror`。该修订需要新的原生结果，不覆盖首次 FAIL。
- C 的初始冻结 SHA256 为 `265f87fa4502d70cec80b7e9008652b93f3217e50bd2254dc14324fad8cbf49d`；SDK 修订为 `766f313aa63fd41546066ef316bbbbc637ce107ac5a7a31b31fabe9c7447f96e`。compile 入口仍为 `16cc2fb81eb95873112e17baaff945471cb2c18472d8c93759cfa4ba52f2b00e`。

## 入口及固定顺序

早期 SDK 检查可在 A/B/D 构建前运行，只编译/签名 helper、观察自身进程与 Keychain 列表元数据：

```text
node scripts/xray-cross-platform/m6/compatibility/posix/mac-keychain-compile.mjs compile
```

所有 A/B/D 准备成功、原 M4 与 Mac A/D 环境完整绑定、早期 compile 报告 PASS 后，先用**单独新 candidate/run**执行原生 fixture 门禁：

```text
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fixture-ci.mjs gate
```

它在私有 Keychain 下顺序运行 A、B、D 的真实 safeStorage 自检，再验证未授权 helper 被拒绝、再运行 A 自检以排除整个 Keychain 不可用的假拒绝，然后恢复/删除。每个 positive probe 使用新临时 probe userData，业务保存尚未发生。负向探针明确禁止自身交互；不修改业务应用开关。

K2 两个架构分别取得证据后，添加下述业务 hooks，再在后续新 run 使用：

```text
node scripts/xray-cross-platform/m6/compatibility/posix/keychain-fixture-ci.mjs business
```

`business` 自带同样的原生门禁，之后在**同一个 sealed lease** 中执行现有 A-B-A-B 和 Mac B-D-B，再统一恢复。不要先在同 run 执行 `gate` 后立即重复 `business`；固定证据目录要求为空，测试密钥不得在同一场景重建重试到成功。

最小调度顺序是：早期 compile → M4 → genuine A prepare/gate → D record/test/prepare → fixture business（含 K2 gate、两条链、恢复）→ D gate/collect 与各场景证据上传。早期 compile 的 continue-on-error 只允许原有测试继续；fixture 入口本身要求其 PASS。root 负责 job 时间预算与 workflow，不取消正在运行的 candidate。

## A-B-A-B 的精确最小 hook

在 `posix/run-macos-roundtrip.mjs` 增加：

```js
import { attachKeychainFixture, FIXTURE_SOURCE_FILES } from './keychain-fixture-hooks.mjs';
```

在 `additionalSources` 中追加 `...FIXTURE_SOURCE_FILES.map(name => join(here, name))`，让原来的 Git/环境绑定覆盖这些新依赖。原环境对象保持原有来源语义；新执行 candidate 必须包含这些源。

把现有单行四阶段循环换为：

```js
const keychainHooks = await attachKeychainFixture(report, ROUNDTRIP.map(plan => plan.name));
for (const [index, plan] of ROUNDTRIP.entries()) {
  await keychainHooks.beforeStage(plan.name);
  await stage(plan, index % 2 === 0 ? a : b, index);
  await keychainHooks.afterStage(plan.name);
}
await keychainHooks.finish();
```

其他 package/source/traffic/cleanup 断言保持原样。`attachKeychainFixture` 没有 fixture 环境变量时返回无操作对象；有变量时则要求真实 lease、精确 context、活跃 owner/guardian、封存状态及逐阶段审计。缺失、伪造或已恢复的 lease 不退回普通场景。

## B-D-B 的精确最小 hook

在 `disabled-macos/run-macos.mjs` 增加：

```js
import { attachKeychainFixture } from '../posix/keychain-fixture-hooks.mjs';
```

将现有 `report.runtimeResult='RUNNING';await stage(...)...` 三阶段调用替换为：

```js
report.runtimeResult = 'RUNNING';
const keychainHooks = await attachKeychainFixture(report, ['B-create', 'D-disabled', 'B-restored']);
await keychainHooks.beforeStage('B-create');
await stage('B-create', b, true, false);
await keychainHooks.afterStage('B-create');
await keychainHooks.beforeStage('D-disabled');
await stage('D-disabled', d, false, true);
await keychainHooks.afterStage('D-disabled');
await keychainHooks.beforeStage('B-restored');
await stage('B-restored', b, false, false);
await keychainHooks.afterStage('B-restored');
await keychainHooks.finish();
```

在 `disabled-macos/admission.mjs` 导入同一 `FIXTURE_SOURCE_FILES` 并将 `...FIXTURE_SOURCE_FILES.map(name => 'scripts/xray-cross-platform/m6/compatibility/posix/' + name)` 追加到 `DEPENDENCIES`。这只扩展新 verifier 的 Git 绑定，不重写冻结的原 Mac environment。

原 `keychainOrAclModified=false` 保留，语义是**这条业务链的阶段期间没有修改 Keychain/ACL**。新增 `report.keychainFixture` 明确记录 `preprovisionedBeforeBusiness=true`、`applicationFirstSystemItemCreateCovered=false`、场景 ID、sealed policy 审计和完整新来源。普通账户场景不能因此被改写为 PASS。外层 `business` 若没有看到两个 runner 的完整 hooks 结果，会 FAIL。

## 恢复、证据与边界

- 外层 Python lease 先拿账户 flock，建立初始配置/写前日志和独立 guardian，再允许创建新文件。Keychain 操作 helper 与 partition CLI 都先停在私有管道屏障；登记 PID/start、固定可接受 exec 转换后才放行。未登记启动状态使清理 UNKNOWN；不会假定进程已经退出。
- `ps` 只读取 PID/PGID/UID，用于发现自有私有 process group 中漏记的存活成员；不按进程名或 group 发信号。未知成员导致失败。实际信号仅发给已记录 PID/start 和固定 executable 身份。
- guardian 继承账户锁 FD，在 owner 死亡后独立恢复；正常完成也独立读回原配置。恢复前后检测外部修改，不声称 API 提供原子 compare-and-swap。若创建中断且尚未取得私有文件身份，允许恢复明确自有的账户设置，但文件删除仍 UNKNOWN，不把清理算通过。
- timeout 元数据通过固定 `security show-keychain-info <private>` 只读检查，必须精确识别 no-timeout 且无 lock-on-sleep；未知系统输出直接 FAIL。业务链不修改密钥/ACL/默认列表或解锁策略。
- `posix/evidence/keychain-fixture/<target>/fixture.json` 和 `environment.json` 是本场景的白名单产物。失败报告保留非秘密的最近原生配置/ACL观察、编译/契约诊断和失败的 safeStorage probe；不上传私有 Keychain、原始密码/PTY、数据库、`.runtime` 或包。
- A-B-A-B 产物使用 `posix/evidence/keychain-roundtrip/<target>/`，避免覆盖普通账户输出。D 保持其已有 `evidence/<target>/runtime.json`，因此该新 run 不再另外先跑同一 D runtime；报告内必须保留新场景标签，root 上传/导入时分别标识。
- 外层未知退出仍 FAIL。`environment.json.runDirectory` 可供独立恢复步骤调用：`<PRODUCT_PYTHON> -B .../mac-keychain-lease.py recover <runDirectory>/config.json`。恢复入口拒绝仍在运行的 owner；已完成场景会再次读取系统配置确认。它不是跨机器或另一个 job 的恢复工具。
- 工作流使用固定 Node 入口 `keychain-fixture-ci.mjs recover`，从当前 target 的固定环境报告验证同一 run/attempt/source、规范 UUID 目录、config/helper 摘要和原配置，再调用上述 Python 恢复；全部前后核验共享 300 秒期限。结果单独写 `recovery.json`，不会修改原 `fixture.status`。缺环境仅记 NOT_REQUIRED；存在环境但 journal 缺失、owner 仍活、已有失败 cleanup 或未知进程均不能取得恢复通过。
- 本轮交付包含生命周期中断后的保守恢复实现和纯逻辑测试；**完整原生故障注入矩阵尚未执行**。K2 应在两个 Mac 架构运行并检查恢复报告。首次系统项创建、真实 login 升级、Developer ID、公证、macOS 13 与真实用户免提示均未覆盖。

本地检查：

```text
node --test scripts/xray-cross-platform/m6/compatibility/posix/keychain-fixture-contract.test.mjs
python -B -m unittest discover -s scripts/xray-cross-platform/m6/compatibility/posix -p test_keychain_lease.py -v
```
