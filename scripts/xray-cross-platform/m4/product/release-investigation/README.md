# CloakBrowser 公开发行查找调查（2026-12-03）

CI `47050083401` 的 macOS ARM64 报告证明：GitHub 认证成功（authorizedRequests=1），但生产 bootstrap 只读取 30 条 release，未发现 `cloakbrowser-darwin-arm64.tar.gz`。这不是这一次的鉴权失败。

匿名 REST 调查请求遇到 `403 / remaining=0` 后未重试、未读取凭据；随后从官方公开 GitHub 页面读取全部 4 页（33 条）、每个 release 的公开 expanded-assets 元数据和两份小型 SHA256SUMS。没有下载浏览器二进制，没有调用许可证接口。快照保存在 `apps/desktop/tests/fixtures/cloakbrowser-public-releases-2026-12-03.json`；它明确标记为 **公开 HTML 规范化后的 REST 字段子集，并非原始 REST 响应**，附来源 URL、响应 hash、日期和上游 README 原文。

| 平台/通道 | 实际观察 | 对本产品的含义 |
| --- | --- | --- |
| 当前 Pro | `chromium-v158.0.8127.36.1-pro`；公开 assets 只有 SHA256SUMS/.sig | 最新二进制需要单独许可流程，不属于现有公开档案下载能力 |
| Windows x64 公开档案 | `chromium-v146.0.7680.177.5`，2026-05-21 | 第一页可找到，保留实际版本，不改写为当前 Pro 版本 |
| macOS ARM64 公开档案 | 第 31 条，`chromium-v145.0.7632.109.2`，2026-03-04T00:09:02Z | 位于第二个 REST 页；截至调查日约 274 天，明显落后当前 Pro |
| Linux ARM64 公开档案 | 第 18 条，`chromium-v146.0.7680.177.4`，2026-04-28 | 公开 metadata 可见，但本轮没有做 Linux 下载或原生运行验收 |

macOS ARM64 官方 SHA-256：

```text
505582aa1bd3971c577f70e0cbbe016431702bdb693529abfd943b5bd9120c1c
```

Windows x64 官方 SHA-256：

```text
b213795cb32c3169f766c74ce1d0275fc89d3df256de39c04da7fb4c23b7fdbe
```

对应官方来源：

- https://github.com/CloakHQ/CloakBrowser/releases?page=4
- https://github.com/CloakHQ/CloakBrowser/releases/expanded_assets/chromium-v145.0.7632.109.2
- https://github.com/CloakHQ/CloakBrowser/releases/download/chromium-v145.0.7632.109.2/SHA256SUMS
- https://github.com/CloakHQ/CloakBrowser/releases/expanded_assets/chromium-v146.0.7680.177.5
- https://github.com/CloakHQ/CloakBrowser/releases/download/chromium-v146.0.7680.177.5/SHA256SUMS
- https://github.com/CloakHQ/CloakBrowser/releases/expanded_assets/chromium-v158.0.8127.36.1-pro
- https://raw.githubusercontent.com/CloakHQ/CloakBrowser/main/README.md

修复只恢复既有公开档案通道：固定 30 条/页，最多 2 页。此上限基于已观察的 33 条记录及 Mac 在第 31 条，不做无限历史扫描。第一页保留原 `?per_page=30`，仅额外允许第二页精确 `?per_page=30&page=2`。不跟随来自 Link header 的任意下一页 URL；短页即结束，满两页仍未找到则报告搜索界限和通道限制。

生产解析器跳过 draft、prerelease 和 Pro 标签；要求当前平台二进制与 SHA256SUMS 在同一个正式公开 release，URL 精确属于该官方 release，校验文件中存在且仅存在一个有效 SHA-256。没有校验文件就不返回 archive；校验下载或内容失败不会退到不校验的下载。原 archive 下载时的哈希校验、TLS 和 macOS 原有签名流程保持生效。

实际选中的 tag、publishedAt、ageDays、页数、首条观察标签、archive hash 会保留在 manifest 的可选 release 信息中，并由 fresh-engine fixture写入结果；不能把兼容档案下载成功当作“最新浏览器、长期安全维护或 Pro 支持”通过。未来公开档案落到第 61 条以外会明确失败，需要重新评估通道和支持策略。

当前官方 README 明确：最新版本每次 launch 需要许可证，免费 key 也需要邮箱注册；这一变更需要独立产品方案。本修复不注册账号、不获取或使用 license key、不伪造资源 URL、不绕过 Pro 授权。

本地验证命令：

```text
node --test apps/desktop/scripts/xray/tests/cloakbrowser-releases.test.mjs
```

测试用官方公开元数据规范化快照和模拟 HTTP 响应执行**实际生产解析器**，零网络、零下载。真实平台下载与解包仍须下轮原生 CI 验证。`inspect-public-releases.py` 是调查时的一次性公开元数据采集工具，不属于生产下载路径；它仅允许已观察的 4 页/33 条集合，集合变化时要求重新调查。
