# Harness Agent Loop 实施计划

> **For agentic workers:** Steps use checkbox (`- [ ]`) syntax for tracking. 按任务顺序执行，每个任务结束跑通自己的测试再进下一个。

**Goal:** 在 oh-my-comate 仓库内新建 `harness/` 模块，实现 provider 无关的 agent 运行循环，接 Anthropic Messages 与 OpenAI 兼容两个 provider，复用现有 read/EditSafe/BashEnhanced/WaitTask/StopTask 五个工具，提供可交互的 CLI。

**Architecture:** 规范化消息模型（canonical blocks）为唯一内部格式；loop 只认 canonical，provider 负责双向翻译；工具派发层复用 `tools/files/suite.mjs` 与 `tools/bash/suite.mjs`，在循环外做参数校验和用户审批；会话以 JSONL 追加落盘。零第三方依赖，全部 Node 标准库 + 全局 fetch。

**Tech Stack:** Node.js >= 22.19 ESM、`node:test`、全局 fetch、node:http（离线 provider 测试）。

## Global Constraints

- Node.js >= 22.19，`"type": "module"`，零第三方运行时依赖，只用 Node 标准库。
- 代码风格跟随仓库：4 空格缩进、单引号、导出函数带 JSDoc。
- 任何输出、日志、错误消息中不得出现 API key。
- BashEnhanced 不是沙箱：破坏性工具必须经过审批回调，除非用户显式 `--yes`。
- canonical block 类型沿用 Anthropic 命名：`text`、`tool_use`。
- 测试全部离线：provider 测试用 node:http 本地服务返回罐头响应，不打真实 API。

## 规范化模型（所有任务共享，唯一定义处）

```js
// canonical content blocks
{ type: 'text', text: string }
{ type: 'tool_use', id: string, name: string, input: object }

// canonical messages
{ role: 'user', content: string }
{ role: 'assistant', content: Block[], stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | string }
{ role: 'tool', toolUseId: string, name: string, text: string, isError: boolean }

// canonical tool schema（直接复用现有 tools 数组的形状）
{ name, description, inputSchema: JSONSchema, annotations? }

// provider 接口
{
  name: string,
  complete: async ({ system, messages, tools, signal }) => assistantMessage  // 抛错表示本次请求失败
}
```

## Review Focus

1. OpenAI 兼容服务差异大（DeepSeek/豆包等对 `max_tokens`、tool_calls 支持不一）：请求被拒绝时必须抛出带状态码和截断正文的错误，不得静默——测试：provider 测试里非 2xx 响应抛出含状态码的错误。
2. 模型返回无法解析的 tool arguments（JSON 截断）：v1 行为是 provider 抛出描述性错误终止本轮，不得把损坏输入执行掉——测试：openai provider 解析罐头 malformed arguments 抛错。
3. 长会话无压缩机制：工具输出本身有界（read 64KiB/页、Bash 64KiB 尾），但多轮累积可能撑爆上下文，表现为 provider 报错浮出——属预期 v1 行为，CLI 错误消息须可读。
4. assistant 回复只有 tool_use 没有 text：循环不得依赖 text 存在——测试：loop 测试中罐头回复无 text block 仍正确推进。
5. 审批回调本身是异步的且可能拒绝：拒绝必须变成 isError 工具结果喂回模型而非抛错中断循环——测试：dispatch 测试 approve 返回 false 时文件未被修改且结果为 isError。

---

### Task 0: git 初始化与 validate 抽取

**Files:**
- Modify: `tools/server.mjs`（移出 validate）
- Create: `tools/validate.mjs`
- 仓库根：`git init` + 基线提交

**Interfaces:**
- Produces: `export function validate({properties, required}, args)` — 从 server.mjs 原样搬出，抛错消息不变（`Required fields: ...` / `Unknown parameter: ...` / `Invalid parameter: ...`）。server.mjs 改为 import，行为不变，由现有 stdio 测试保证。

- [ ] **Step 1: git init 并提交基线**

```bash
cd oh-my-comate-main && git init && git add -A && git commit -m "baseline: existing comate plugin"
```

- [ ] **Step 2: 抽取 validate**

`tools/validate.mjs` 原样接收 server.mjs 第 14-31 行的函数并 export；server.mjs 改为 `import {validate} from './validate.mjs'`。

- [ ] **Step 3: 跑现有测试确认无回归**

Run: `npm test`
Expected: 31 pass 0 fail

- [ ] **Step 4: Commit** `refactor: share tool argument validation`

---

### Task 1: loop 核心 `harness/loop.mjs`

**Files:**
- Create: `harness/loop.mjs`
- Test: `harness/loop.test.mjs`

**Interfaces:**
- Produces:

```js
export async function runAgentLoop({ provider, system, messages, tools, execute, maxRounds = 32, signal, onEvent })
// → { messages, stopReason, rounds }
// messages 为调用方传入数组，循环就地 push assistant/tool 消息
// onEvent 可选，收到 { type: 'assistant', message } 与 { type: 'tool_result', message }
```

- 行为契约：
  1. 每轮调 `provider.complete({ system, messages, tools, signal })`，push assistant 消息并发事件。
  2. 回复中无 `tool_use` block → 返回 `stopReason` 为回复的 stopReason。
  3. 有 tool_use → 按顺序逐个 `execute(use, signal)`；execute 抛错时捕获并转为 `{ text: error.message, isError: true }`，循环不中断。
  4. 每个结果 push 为 `{ role: 'tool', toolUseId: use.id, name: use.name, text, isError }`。
  5. 达到 maxRounds 仍在要工具 → 返回 `stopReason: 'max_rounds'`。
  6. provider.complete 抛错（含 abort）直接向上传播，不捕获。

- [ ] **Step 1: 写失败测试**

罐头 provider：闭包队列依次返回预设回复。断言要点：
- 一轮 tool_use 后一轮纯文本：`messages` 角色序列为 user/assistant/tool/assistant，`stopReason === 'end_turn'`
- 单个回复里两个 tool_use → 按顺序执行、按顺序 push 两条 tool 消息
- execute 抛错 → tool 消息 `isError: true` 且 text 为错误消息，循环继续到结束
- execute 记录收到的 use 对象含原始 id/name/input
- 罐头回复只有 tool_use 无 text → 正常推进
- 永远返回 tool_use → `stopReason === 'max_rounds'`，rounds === 传入上限
- onEvent 收到事件序列类型为 assistant/tool_result 交替

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test harness/loop.test.mjs`
Expected: fail（模块不存在）

- [ ] **Step 3: 实现 `runAgentLoop`**

约 40 行；for 循环 + 上述契约，无隐藏状态。

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test harness/loop.test.mjs`
Expected: pass

- [ ] **Step 5: Commit** `feat(harness): provider-agnostic agent loop`

---

### Task 2: 工具派发 `harness/dispatch.mjs`

**Files:**
- Create: `harness/dispatch.mjs`
- Test: `harness/dispatch.test.mjs`

**Interfaces:**
- Consumes: `createFileSuite`/`tools`（tools/files/suite.mjs）、`createCommandSuite`/`tools`（tools/bash/suite.mjs）、`validate`（tools/validate.mjs）
- Produces:

```js
export function createToolExecutor({ root, approve })
// → { tools, execute, close }
// tools: 五个工具的 canonical schema 数组（合并两个 suite 的 tools 导出）
// execute: async (use, signal) => { text, isError } —— 永不抛错
// close: () => void —— 清理后台任务
```

- 行为契约：
  1. 未知工具名 → `{ isError: true, text: 'Unknown tool: ...' }`。
  2. 先 `validate(tool.inputSchema, use.input)`，校验抛错 → isError 结果。
  3. `annotations.readOnlyHint !== true` 的工具先 `await approve(use)`；approve 返回 falsy → `{ isError: true, text: 'User denied this operation.' }`，不执行。
  4. read/EditSafe 走同步 fileSuite，返回字符串包成 `{ text, isError: false }`；抛错 → isError。
  5. Bash 三件套走 `shell.call(name, input, signal)`，结果原样返回。

- [ ] **Step 1: 写失败测试**

fixture 用 `mkdtempSync` 建临时工作区（参照 tools/plugin.test.mjs 的 fixture 写法，注意 root 下要有子目录因为 workspacePaths 拒绝家目录/根）。断言要点：
- read 读真实文件 → isError false，文本含 `snapshot:`；且 approve 未被调用
- WaitTask 也不触发 approve（readOnlyHint）
- EditSafe 无 snapshot → isError 含 `read`；先调用 `read` 再调用 `EditSafe` 且 approve true → 文件被改
- approve 返回 false → isError 含 `denied`，文件内容未变
- approve 收到 use 含 name 与 input
- 未知工具 `Nope` → isError 含 `Unknown tool`
- read 缺 file_path → isError 含 `Required fields`
- input 为 null/数组 → isError 不抛出
- BashEnhanced `pwd` approve true → 文本含工作区路径
- 所有 execute 调用不 reject（用 try/catch 断言无异常飞出）

- [ ] **Step 2: 跑测试确认失败** → **Step 3: 实现**（约 70 行）→ **Step 4: 跑测试确认通过** → **Step 5: Commit** `feat(harness): tool executor with validation and approval`

---

### Task 3: Anthropic provider

**Files:**
- Create: `harness/providers/anthropic.mjs`
- Test: `harness/providers/providers.test.mjs`（两个 provider 共用一个测试文件，本任务先写 anthropic 部分）

**Interfaces:**
- Produces:

```js
export function createAnthropicProvider({ apiKey, model, baseUrl = 'https://api.anthropic.com', maxTokens = 8192, fetchImpl = fetch })
// → provider（接口见规范化模型）
export function toAnthropicMessages(messages)   // 纯函数，canonical[{user|assistant|tool}] → wire
export function fromAnthropicResponse(json)      // 纯函数，wire response → canonical assistant message
```

- 序列化契约：
  - 连续的 `role: 'tool'` 消息合并为**一条** user 消息，content 为 `tool_result` block 数组（`tool_use_id`/`content`/`is_error`）
  - assistant blocks 原样透传（canonical 命名与 Anthropic 一致）
  - tools 映射为 `{ name, description, input_schema }`
  - 请求：POST `${baseUrl}/v1/messages`，头 `x-api-key`、`anthropic-version: 2023-06-01`；body `{ model, max_tokens, system, messages, tools }`
  - 非 2xx → 抛 `Error`，消息含状态码与截断到 300 字符的响应正文（不得含请求头）
  - 响应：content 透传 text/tool_use blocks，`stop_reason` 原样作为 stopReason

- [ ] **Step 1: 写失败测试**

用 `node:http` 起本地服务：记录收到的请求方法/路径/头/body，返回罐头 JSON。断言要点：
- 路径 `/v1/messages`；`x-api-key` 头与 `anthropic-version` 正确
- user/assistant/tool(连续两条) 序列化：tool 合并为一条 user 消息，含两个 tool_result block
- tools 键名为 `input_schema` 而非 `inputSchema`
- 罐头响应含一个 text + 一个 tool_use → canonical 两个 block，stopReason 为 `tool_use`
- 服务返回 429 + 错误正文 → complete reject，消息含 `429`
- toAnthropicMessages/fromAnthropicResponse 纯函数单测：空 tools 数组不出现在 body 由 complete 控制（tools 为空时 body 不含 tools 键）

- [ ] **Step 2-5:** 确认失败 → 实现（约 90 行，fetch + AbortSignal.any 超时 120s）→ 确认通过 → Commit `feat(harness): anthropic messages provider`

---

### Task 4: OpenAI 兼容 provider

**Files:**
- Create: `harness/providers/openai.mjs`
- Test: `harness/providers/providers.test.mjs`（追加）

**Interfaces:**
- Produces:

```js
export function createOpenAIProvider({ apiKey, model, baseUrl = 'https://api.openai.com/v1', maxTokens = 8192, fetchImpl = fetch })
export function toOpenAIMessages(system, messages)  // 纯函数
export function fromOpenAIResponse(json)             // 纯函数
```

- 序列化契约：
  - system 变首条 `{ role: 'system', content }`
  - assistant → `{ role: 'assistant', content: text拼接或null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] }`；无 tool_use 时无 tool_calls 键
  - 每条 `role: 'tool'` → 独立 `{ role: 'tool', tool_call_id, content: text }`
  - tools → `[{ type: 'function', function: { name, description, parameters } }]`
  - 请求：POST `${baseUrl}/chat/completions`，头 `Authorization: Bearer <key>`
  - 响应 `choices[0].message`：content 非空 → text block；tool_calls 的 arguments `JSON.parse` 失败 → 抛含工具名的错误；finish_reason 映射 `stop→end_turn`、`tool_calls→tool_use`、`length→max_tokens`，其余原样

- [ ] **Step 1: 写失败测试**

同样 node:http 本地服务。断言要点：
- 序列化：system 首条；assistant 的 input 被 stringify；tool 角色独立成条
- 罐头响应解析：text + 两个 tool_calls → canonical 形状正确，finish_reason `tool_calls` → stopReason `tool_use`
- malformed arguments 罐头 → complete reject 含工具名
- 401 响应 → reject 含 `401` 且不含 apiKey 字符串

- [ ] **Step 2-5:** 确认失败 → 实现（约 100 行）→ 确认通过 → Commit `feat(harness): openai-compatible provider`

---

### Task 5: 会话日志 + CLI

**Files:**
- Create: `harness/session.mjs`、`harness/cli.mjs`
- Test: `harness/session.test.mjs`、`harness/cli.test.mjs`

**Interfaces:**
- Consumes: 前四个任务全部产物
- Produces:

```js
// session.mjs
export function createSessionLog({ dir, id }) // → { path, record(entry) }
// entry: { type: 'user'|'assistant'|'tool'|'meta', ... }；每行一条 JSON，追加写，带 ts

// cli.mjs 用法
// node harness/cli.mjs --provider <anthropic|openai> --model <id> [--base-url URL] [--root DIR] [--yes] [--max-rounds N] [prompt...]
```

- CLI 行为契约：
  1. key 读取：`ANTHROPIC_API_KEY` 或 `ANTHROPIC_BASE_URL`；`OPENAI_API_KEY` 或 `OPENAI_BASE_URL`（base-url flag 优先）。缺 key → 退出码 1 且错误消息指明缺哪个环境变量。
  2. 无 prompt 参数 → readline REPL（`> `），`/exit` 退出；有 prompt → 跑一轮任务后退出。
  3. 审批：非 readOnly 工具打印工具名 + 关键参数（BashEnhanced 显示 command 与 working_directory；EditSafe 显示 file_path），readline 问 `Approve? [y/N]`，默认否；`--yes` 全部自动批准；非 TTY 且无 `--yes` → 拒绝并继续循环。
  4. 运行中 SIGINT → abort 当前 loop（AbortController），回到提示符；提示符下 SIGINT → 退出并 `close()` 清理后台任务。
  5. assistant text 逐轮打印；工具结果 isError 时打印一行摘要。
  6. 会话日志默认写 `<root>/.harness/sessions/<timestamp>.jsonl`，user/assistant/tool 每条都记录。
  7. 内置 system prompt：简述五个工具用法（参照 rules/omc-tools.mdr）+ 当前工作区路径。

- [ ] **Step 1: 写失败测试**

- session：record 三条后逐行读回 JSON.parse，字段完整；目录不存在时自动创建
- cli 冒烟：`node harness/cli.mjs --provider anthropic` 无 key 环境 → 退出码 1，stderr 含 `ANTHROPIC_API_KEY`（用 spawn 断言，清空 env 中的 key）

- [ ] **Step 2-5:** 确认失败 → 实现（session 约 30 行，cli 约 180 行）→ 确认通过 → Commit `feat(harness): session log and interactive cli`

---

### Task 6: 全量接线与收尾

**Files:**
- Modify: `package.json`（test 脚本加 `harness/*.test.mjs harness/providers/*.test.mjs`）
- Modify: `公用.md`（追加 completed 记录）

- [ ] **Step 1: 全量测试**

Run: `npm test`
Expected: 原 31 + 新增全部 pass

- [ ] **Step 2: 手动验证（需真实 key，用户执行或由用户提供后执行）**

```bash
node harness/cli.mjs --provider openai --model deepseek-chat --base-url https://api.deepseek.com/v1 "读取 package.json 并告诉我项目名"
```

预期：loop 发起 read → 拿到结果 → 模型总结退出。Anthropic 同理用 `--provider anthropic`。

- [ ] **Step 3: verify:plugin 确认插件侧无回归**

Run: `npm run verify:plugin`
Expected: pass

- [ ] **Step 4: 更新 公用.md 追加 completed 记录，Commit** `chore: wire harness tests`
