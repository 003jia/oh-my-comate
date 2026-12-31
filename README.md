# oh-my-comate

oh-my-comate 通过 Comate 插件提供文件读取、编辑和 Bash，使用普通 iDev 图标启动。插件不修改 iDev 或 Agent SDK，也不依赖补丁副本。

## 运行截图

独立命令行 `omc-harness` 读取 `package.json` 后，会先展示待执行的命令和工作目录。输入 `y` 批准后，版本检查确认两个清单的版本均为 `1.0.0`。

![omc-harness 读取项目文件，经确认执行 npm run version:check 并返回 Version 1.0.0 OK](docs/screenshots/harness-approval.png)

截图来自本地终端。演示用的 `offline-demo` 通过脚本模拟模型响应，文件读取、命令审批和版本检查均由 CLI 实际执行。

<details>
<summary>查看命令帮助和会话状态</summary>

输入 `/help` 查看可用命令，输入 `/status` 确认当前模型、工作目录和审批模式。

![omc-harness 的 /help 命令列表与 /status 会话信息](docs/screenshots/harness-status.png)

</details>

## 快速开始

需要 Node.js 22.19+（iDev 的 PATH 中须有 `node`）、`/bin/bash` 和支持 MCP、PreToolUse、审批的 Comate。只在信任的项目中启用。在本仓库或解压后的 `oh-my-comate` 根目录运行：

```bash
npm run plugin:install -- "/绝对路径/目标项目"
```

省略目标路径会安装到当前项目。安装器只复制运行所需的文件到目标项目的 `.comate/plugins/oh-my-comate/`，不覆盖已有安装。重开该项目和 Comate 会话，在 `/mcp` 检查 `omc` 下的六个工具。项目同名插件优先于个人副本。升级或恢复原生工具时，将此目录移出 `plugins/`，按需重新安装，再重开项目。不要只停 MCP 而保留拦截 Hook。

## 插件工具

| 原生调用 | 插件工具 | 说明 |
| --- | --- | --- |
| `Read` | `mcp__omc__read` | `file_path` 读取现有 UTF-8 文本。返回快照 ID 和最多 64 KiB 的分页正文。续读传 `snapshot` 与 `metadata.next` 的全部字段。 |
| `Edit` | `mcp__omc__EditSafe` | 必须带同一文件的 `snapshot`、`old_string`、`new_string`。精确匹配，批量改用 `replace_all: true`。写入前检查冲突，通过同目录临时文件原子替换。 |
| `Bash` | `mcp__omc__BashEnhanced` | 传 `command`，可设 `working_directory`、`timeout_ms`、`run_in_background`。默认和最大执行时长 10 分钟。拒绝固定 sleep 前缀。 |
| 插件后台任务 | `mcp__omc__WaitTask`、`mcp__omc__StopTask` | 仅接受本连接的 `task_id`。等待默认 30 秒，等待超时不停止命令。任务输出在内存中保留尾部，主动等待获取结果，断开连接时终止运行中的任务。 |
| 联网搜索 | `mcp__omc__WebSearch` | `query` 必填，`max_results` 1-10（默认 5）。通过 DuckDuckGo HTML 端点在公网检索，返回标题、URL 和摘要。会向外部发送查询内容，不要把密钥写进 `query`；需要同意审批。只读，不读写工作区。 |

主会话中原生工具名可能仍然可见。`PreToolUse` 在执行前拒绝上述三项原生调用及其别名，规则引导模型改用插件。拒绝不是自动转发。其他原生工具不受影响。插件快照不写入原生文件缓存，不要混用原生覆盖写入。插件不提供图片、表格等原生预览。

**授权与范围**：保持 MCP 与插件 Hook 同时开启。Hook 对读取、编辑和执行命令请求宿主确认，权限由宿主决定。不要将服务单独配置为免审批。文件工具仅支持传入的单个工作区，拒绝 `.git`、`.comate`、符号链接、多重硬链接和超过 5 MiB 的文件。Bash 只限制初始工作目录，**不是沙箱**，命令以当前用户权限执行，可能访问工作区外的资源。

快照保存在本次连接内，最多 128 个。文件被其他进程修改后须重新读取。撤销最近一次插件编辑：向 `EditSafe` 传 `file_path`、该次编辑返回的 `snapshot` 和 `undo: true`。它不接入 iDev 原生撤销历史。

## Harness CLI（独立命令行）

`harness/` 是独立于 Comate 插件的 Agent 运行循环，可直接在终端使用，不依赖第三方包。首次在本仓库根目录执行 `npm link` 后即可全局调用 `omc-harness`（未 link 时也可用 `npm run harness -- ...`）。

```bash
export OPENAI_API_KEY="sk-..."        # 或 ANTHROPIC_API_KEY
omc-harness --provider openai --model deepseek-chat \
  --base-url https://api.deepseek.com/v1 \
  --root "/绝对路径/工作区" "读取 package.json 并告诉我项目名"
```

- provider：`openai` 走 OpenAI 兼容接口（默认 `https://api.openai.com/v1`，读取 `OPENAI_API_KEY` / `OPENAI_BASE_URL`）；`anthropic` 走 Anthropic Messages（默认 `https://api.anthropic.com`，读取 `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`）。`--base-url` 优先于环境变量；Anthropic 的地址写主机根即可，CLI 会自行追加 `/v1/messages`。
- `--model`：模型 ID，必填。
- `--root`：工作区目录，默认当前目录。`read` / `EditSafe` 只能访问该目录，`BashEnhanced` **不是沙箱**。
- `--max-rounds`：单次请求的最大工具循环轮数，默认 32。
- `-h` / `--help`：打印完整用法（选项、环境变量、审批说明、退出码与示例）并以退出码 0 结束；不加 prompt 时进入交互 REPL。
- 缺少 API key 时运行会输出 `Missing API key: set ...` 并以退出码 1 结束。

**审批交互**：`EditSafe`、`BashEnhanced`、`StopTask` 等非只读工具在调用前会打印 `Approval required — <工具名>` 与关键参数，再询问 `Approve? [y/N]`（默认否，只有输入 `y` 才批准）：

- `EditSafe`：显示 `file_path`、`replace_all` 是否开启，以及截断后的 `old_string → new_string`。
- `BashEnhanced`：显示 `command`、`working_directory`（相对 `--root` 解析）、`background` 是否开启、`timeout`（默认 600000 ms），并附“以当前用户权限运行、不是沙箱”的警告。
- `StopTask`：显示 `task_id` 并提示会停止仍在运行的后台任务。
- 在审批提问期间按 Ctrl-C 会取消本次操作（显示 `(approval cancelled)`），该工具返回错误结果，循环继续而不是退出。
- 非 TTY 环境（管道、CI 等）且未加 `--yes`：启动时明确提示 `stdin is not a TTY: edit and command tools are auto-denied. Pass --yes to auto-approve non-read-only tools.`，所有需审批调用被自动拒绝；加 `--yes` 时启动打印 `Approval prompts disabled (--yes): ...`，全部自动批准。只读工具（`read`、`WaitTask`）不受影响，无需审批。

**交互 REPL**：不带 prompt 参数运行进入 `> ` 提示符，`/exit` 或 Ctrl-D 退出；运行中按 Ctrl-C 中止当前轮并回到提示符，空闲提示符下按 Ctrl-C 退出。带 prompt 时执行一轮后退出。

**终端界面**：stdout 为 TTY 时，启动会打印紧凑抬头（`◆ omc-harness · provider/model · approvals ...` 与工作区/日志路径）并使用 ANSI 配色清晰区分不同角色：用户输入使用 `You › ` 提示符，发送后渲染为青色 `❯ You` 与左侧 `┃` 引用块；模型回复以绿色 `◆ Assistant · <model>` 标题行与干净无前缀正文区分，空行隔离；工具调用以缩进暗青色 `  → ...` 显示在 stderr，等待模型时显示单行 spinner（`thinking · round n/max · 耗时`）。设置 `NO_COLOR=1`（非空值）会关闭颜色与 spinner，保留纯文本的角色标签与结构分隔；stdout 不是 TTY（管道、CI）时保持纯文本输出，不打印抬头、角色标签与 spinner，瞬时状态仍写 stderr。REPL 支持四个斜杠命令：`/help` 列出命令与说明，`/status` 显示 provider、model、root、会话日志、max rounds、审批模式与当前内存消息数，`/clear` 仅清空内存中的对话上下文（会话日志保留），`/exit` 离开 REPL；未知命令会提示 `Unknown command` 并继续等待输入。

**退出码**：

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功；`--help`；REPL 正常退出（`/exit` 或 Ctrl-D） |
| `1` | 参数/配置错误（缺 provider、缺 key、缺 model 等），或任务/模型请求失败 |
| `2` | 单发模式达到 `--max-rounds` 上限 |
| `130` | 被 Ctrl-C 中断（单发运行中或 REPL 空闲提示符） |

**会话日志**：用户、助手与工具消息逐行追加为 JSONL，写入 `<root>/.harness/sessions/<时间戳>.jsonl`；`.harness/` 已在 `.gitignore` 中忽略。日志可能包含工具输出与文件内容，分享前先检查。

## 旧版 Agent 副本（可选）

旧版脚本和 Read64 独立安装包仍保留，用于需要原生工具集成或 Skill 推荐的场景。它们与上述插件是两条独立路径。要测试旧版原生工具，请先移出插件，避免拦截。

双击 `scripts/omc.command` 启动旧版独立窗口，仅此模式需要构建副本。

| 模块 | 用法 |
| --- | --- |
| [Read 分页](tools/read/) | 每页最多返回 64 KiB 文本。遇到 `partial` 时按 `next` 续读，超长单行也能接着读。 |
| [Bash 与 WaitTask](tools/bash/) | 用 `timeout_ms` 限制命令运行时间。后台任务用 `WaitTask` 等待，任务结束就返回，无需预估 `sleep` 时长。 |
| [原子写入](tools/atomic-write/) | Write、Edit 和 ApplyPatch 写入普通文件时，先写完临时文件再原子替换。多文件补丁按文件生效，不保证整体提交。 |
| [Skill 推荐](skill-invocation/) | 每次提问最多推荐 3 个相关技能，也可主动搜索，按需加载技能正文。 |

## 开发与发布

在 Git 工作区中运行：

```bash
npm test                # 运行独立单元测试
npm run verify:plugin   # 在临时项目安装插件，用本机原版 iDev 的 Hook 与 MCP 加载器验证
npm run verify          # 构建或复用本地 Agent 副本，运行集成验证
npm run version:check   # 核对 package.json 和 plugin.json 的版本
npm run package         # 生成 dist/oh-my-comate-<版本号>.zip
```

发布时，用 `npm run version:set -- 0.2.0` 同步两个清单的版本号（以 `0.2.0` 为例）。提交两个清单后，给该提交打上 `v0.2.0` 标签并推送标签。GitHub Actions 会核对版本、运行测试、打包并将 ZIP 上传到 GitHub Release。
