# M1 资产与校验器的进程契约审查记录

范围：只读审查；未修改其他工作包的生产文件。审查依据为 [M2进程契约](process-adapter-contract.md) 和 M0 已验证的监管前提。

## 已对齐

- `asset-contract.mjs` 严格组合：Windows `XrayHost.exe / protocolVersion:1 / socks5`；四个POSIX目标 `xray-host / protocolVersion:2 / http`。guardian复用同一个POSIX binary，不新增第二条资产。
- `VerifiedXrayAssets` 的路径、摘要、入口协议和宿主协议字段可供后续adapter使用；M1不接入运行时服务，不用静态格式检查冒充宿主功能。
- runtime v2存在但错误时不fallback，旧资源只允许Windows缺少v2时进入legacy路径。
- POSIX setuid/setgid位曾不在执行权限检查中；已通知作者并被采纳，verifier拒绝06000并补4755/2755负例。原生平台执行结果由M1 CI汇总，Windows跳过不能算该权限场景通过。
- 新构建Windows宿主将在M2增加check/version显式入口，但serve协议1保持；真正旧v1宿主不因此自动获得check能力。M1 parser无需添加能力字段，实际能力由M2版本自报与功能验收交叉核对。

## 门禁必须明确的中间态

1. 新 `prepare-xray.mjs` 要求显式子命令、目标和staging，而现有 `package-windows.mjs` 仍以无参数调用它；此时旧打包入口会报参数错误。
2. 源manifest升级schema2后，尚未接入新verifier的 `VlessRuntimeService` 仍读取顶层 `executableSha256`。M1模块单测和旧安装包运行不能证明这一开发目录的旧预检仍可用。
3. 上述两项已同步根任务与资产作者。可将未接入模块保留为明确的阶段中间态，但M1状态必须写清兼容性尚待接线，不能把旧服务/原打包命令未运行归入通过。

根任务已确认阶段处理：M1工作区不合主、不发布，不声称原dev/package入口可用；M1 gate限定五平台core静态准备、v2/legacy读回、原Windows宿主独立fixture。资源定位、适配器、predev及所有package入口在M3/M4集成闭合，届时才形成产品候选。最终需求保留，M1不添加不完整wrapper或回写源资源掩盖中间态。

## 后续实现注意点

- macOS finalize可采集内层签名后的实际字节摘要，但mode=`ad-hoc`/`developer-id`字符串、Mach-O格式和摘要本身不证明签名有效，也不证明所有变化都只来自签名。正式链路必须校验上游输入、实际内层签名、生成清单、外层封印及打包后验收；M1元数据采集不能被称为M6签名验收。
- 文件读取目前有读取前size检查和读取后身份/时间复查；如果读取期间文件增长，普通readFile仍可能先分配超过限额的内存后才失败。可使用受限读取（最大值+1）保持限额在读取过程中有效。此建议不改变文件摘要或信任来源规则。
- 所有源格式/验收记录只对当前candidate和目标有效；新host的--version自报必须与M1严格组合一致，不能单凭一个自报字段绕过资产校验。

以上为审查意见与已确认的源码状态，是否全部进入M1候选由根任务及对应作者按阶段边界处理；没有在此文件宣称这些中间态已经修复。

## 冻结资产候选独立审查

本次读取 `assets.mjs`（起始摘要 `3f22a703161cf8e9f52ff36cce03b4e06c6e7e2840c19410b1c8fb1bc645adc0`）、`asset-contract.mjs`（`18a97a5b7fc727b93947c1f0bdcac0158e170882b5be481d719166898d7cd1d7`）和 `tests/assets.test.mjs`（`ba0dbb08731b3523fa2022574d78094c573ab50dee61974672c08a2be418656d`）。只读审查，未重复作者已通过的本地34项测试；后续修复以作者新摘要和原生CI为准。

已确认：

- readRegularFile使用打开时size+1的固定缓冲，读取期间文件增长不会触发无界readFile分配；前后size、mtime/ctime、dev/inode与路径替换检查参与失败判断。
- ZIP先核对固定archive摘要，遍历完整central目录并拒绝越界/绝对/反斜杠/设备名、大小与数量超限、重复/大小写碰撞、加密或不支持压缩、symlink/特殊类型；只在内存物化精确core成员，随后核对core摘要，不把其他entry解压到磁盘。
- prepare按显式target和隔离stage创建，既有stage拒绝覆盖；下载digest失败不promote archive，失败receipt记录阶段，prepare不会提前生成runtime清单。
- Windows真实路径包含锁定官方core、C#编译的Job宿主、相同host内容的finalize复用、精确包内文件验证及真实SOCKS问候；测试不是只有合成PE头。非Windows不制造生产POSIX占位host，缺host时finalize明确失败。
- macOS finalize已经增加本机codesign strict验证、签名类型读取及签后字节复读，不能再沿用前一版“只采摘要不验签”的描述。但它仍不是外层app公证/整包验收，也不证明任意已签Mach-O相对上游代码只有签名变化。

发现一项需关闭的实现问题：developer-id分支只检查`codesign --verify --strict`及display中的`Authority=Developer ID Application:`名称前缀。非Apple自签证书也可采用相同subject名字；签名结构有效与签名名称不能证明Apple Developer ID信任链。已要求作者使用明确Apple anchor及Developer ID叶证书OID requirement核验，或在M1明确拒绝该模式。该问题针对M1已实现的签名模式声明，不要求提前开发M4/M6公证流程。除该项之外，本轮未发现新的资产工作包阻断问题。
