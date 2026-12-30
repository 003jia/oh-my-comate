# oh-my-comate

一个用于修改部分 Comate 实现的 Comate 插件。目标是**深度优化 Comate 的 Agent 设计**，让 Comate 在**工具设计、记忆设计、上下文管理**等方面得到全面优化。

## 已实现的运行时优化

| 模块 | 行为 |
| --- | --- |
| [工具 · Read](tools/read/) | 每次最多返回 48 KiB UTF-8 文本，行号和元数据计入预算。跨页时提供下一行和列号，超长单行也可续读。 |
| [工具 · Bash](tools/bash/) | 拒绝固定 `sleep` 前缀，支持 `timeout_ms` 限时终止，并提供 `WaitTask` 等待后台命令。 |
| [Skill 调用](skill-invocation/) | 每次提问按匹配度推荐 0～3 个可见技能，支持主动搜索和按名称读取正文。文件变化时刷新目录缓存。 |

这些模块在本机的独立 Agent 副本里运行。只在插件市场安装仓库或把它放进插件目录，不会替换内置 Read 或改变系统提示词。需要使用下方启动器才能启用这些优化。

### 在 macOS 上使用

已验证 iDev 4.6.2、Comate 4.13.4、Agent 0.2.1 和 SDK 0.1.0 的 V12 路径。需要 Node.js 22.19 或更高版本、npm、patch 和 shasum。无需安装 npm 依赖。

在仓库根目录运行以下命令。也可以直接双击 [scripts/omc.command](scripts/omc.command) 构建并启动。

```bash
npm test          # 独立单元测试，无需安装 iDev
npm run check     # 只校验本机 iDev 的关键文件版本
npm run build     # 从本机原安装构建副本
npm run verify    # 运行 Read、Skill、AgentEngine 和缓存回归
npm run verify:events  # 用本机文件系统验证原生监听
npm start         # 在独立 iDev 窗口中加载本地 Agent
```

- **默认路径**　从 `/Applications/iDev.app` 读取原始文件，构建到 `.local/omc/agent`。可通过 `IDEV_APP`、`COMATE_AGENT_HOME` 和 `OMC_HOME` 分别指定应用、原始 comate-agent 及构建目录。只构建分页版见 [Read 模块说明](tools/read/README.md)。
- **使用与回退**　启动器使用独立的配置和守护进程目录，首次可能需要登录。退出该窗口并从原应用图标启动即可切回。原有窗口不受影响。
- **升级**　副本依赖本机 iDev 的组件。升级后重新执行校验，若与支持的版本不符，脚本会停止。需要重新构建时请为 `OMC_HOME` 指定新目录。不要上传生成的运行副本或个人会话。
- **验证范围**　命令行校验使用合成样例和离线模型回复。详见 [Skill 目录验证和性能测量](skill-invocation/README.md)。

## 优化方向

- **工具设计**：改进工具的触发时机、使用规范、安全约束与输出行为（Skills、Hooks、MCP 等）
- **记忆设计**：优化全局/项目记忆的组织结构、写入时机与检索方式
- **上下文管理**：优化上下文的收集、分层、压缩与按需加载策略
- 以及其他对 Comate 现有实现的深度定制与增强

## 设计与边界

仓库保留 Comate 的插件扩展点。运行时模块只修改构建出的本地副本，保留原应用安装文件、系统 Skill 和工具权限检查。插件目录可承载以下组件。

- **Skills / Rules**：规范 Agent 的行为与知识
- **Subagents**：定制专用子智能体与工具集
- **Hooks**：在 `PreToolUse` / `PostToolUse` / `Stop` 等事件上拦截、放行或补充反馈
- **MCP**：接入外部工具与服务

## 目录结构

```
oh-my-comate/
├── tools/read/       # Read 分页逻辑、差异补丁和验证脚本
├── tools/bash/       # Bash sleep 拦截、timeout_ms 和 WaitTask 实现与验证
├── skill-invocation/ # Skill 推荐、搜索、缓存和文件监听
├── scripts/          # 组合构建入口、校验清单和启动器
├── package.json      # 本地测试和构建命令
├── plugin.json   # 插件清单（必需）
├── skills/       # 技能：每个技能一个子目录，含 SKILL.md
├── agents/       # 子智能体：<agent-name>.md（YAML frontmatter + prompt）
├── hooks/        # hooks/hooks.json（事件驱动自动化）
├── rules/        # 规则：<rule-name>.mdr（YAML frontmatter + 规范）
├── mcps/         # MCP server 配置
└── README.md
```

`skills/` 用来放可被 Comate 发现的技能定义。`skill-invocation/` 用来维护选择和调用这些技能的实现。

## 安装插件组件

Comate 会从以下目录自动发现插件——无需单独的注册步骤：

- 项目级：把本仓库复制或软链到 `<workspace>/.comate/plugins/oh-my-comate/`
- 个人级：复制或软链到 `~/.comate/plugins/oh-my-comate/`
- 远端：在 Comate 插件市场 UI 填写 git URL 安装

软链示例：

```bash
mkdir -p "$HOME/.comate/plugins"
ln -s "$PWD" "$HOME/.comate/plugins/oh-my-comate"
```

不要通过创建 `.comate/plugin.json` 来启用插件——该文件只记录已禁用的插件名单。

## 开发

通过 `create-plugin` skill（或 `create-skill` / `create-subagent` / `create-rule`）创建组件，或手动参照
`~/.comate/skills/.system/create-plugin/references/` 编写：

| 组件 | 路径 | 说明 |
|------|------|------|
| Skill | `skills/<name>/SKILL.md` | YAML frontmatter：`name`、`description`（3+ 触发短语）、`version` |
| Agent | `agents/<name>.md` | YAML frontmatter：`name`、`description`，可选 `model`、`tools` |
| Hook | `hooks/hooks.json` | 事件配置（`PreToolUse`、`PostToolUse`、`Stop` 等） |
| Rule | `rules/<name>.mdr` | YAML frontmatter：`description`、`alwaysApply`、`globs` |
| MCP | `mcps/<server>.json` | stdio / SSE / HTTP / WebSocket server |

Hooks 的改动需要重启会话生效；其他组件改动后重新加载 IDE 即可。
