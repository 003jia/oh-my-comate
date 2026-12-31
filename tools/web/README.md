# 联网搜索（WebSearch）

`WebSearch` 通过 DuckDuckGo 的 HTML 检索端点查询公网，只用 Node 标准库的 `fetch`，无需 API key。

| 参数 | 说明 |
| --- | --- |
| `query` | 必填，1–400 字符。会原样发往外部服务，不要包含密钥。 |
| `max_results` | 可选整数 1–10，默认 5。 |

返回编号列表：标题、解包后的目标 URL（DuckDuckGo 的重定向链接会还原为 `uddg` 目标）和摘要。无结果返回 `No results for: <query>`；HTTP 失败、超时（15 秒）和取消都返回 `isError: true`。

- 只读：`annotations.readOnlyHint: true, openWorldHint: true`，不读写工作区，不经过 `tools/files/workspace.mjs`。
- 在 Comate 插件里由 `hooks/hooks.json` 归入 `omc-confirm-tool`，调用前需用户确认。
- 实现：`suite.mjs` 导出 `tools`、`createWebSuite({endpoint, fetchImpl})` 和 `parseResults(html, max)`；测试 `suite.test.mjs` 全部离线，用注入的 `fetchImpl` 和固定 HTML。
