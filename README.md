# oh-my-comate

一个用于修改部分 Comate 实现的 Comate 插件。目标是**深度优化 Comate 的 Agent 设计**，让 Comate 在**工具设计、记忆设计、上下文管理**等方面得到全面优化。

## 优化方向

- **工具设计**：改进工具的触发时机、使用规范、安全约束与输出行为（Skills、Hooks、MCP 等）
- **记忆设计**：优化全局/项目记忆的组织结构、写入时机与检索方式
- **上下文管理**：优化上下文的收集、分层、压缩与按需加载策略
- 以及其他对 Comate 现有实现的深度定制与增强

## 设计与边界

Comate 内置工具与系统 Skill（`~/.comate/skills/.system/`）不可直接修改或覆盖。本插件通过 Comate 插件系统提供的扩展点实现优化：

- **Skills / Rules**：规范 Agent 的行为与知识
- **Subagents**：定制专用子智能体与工具集
- **Hooks**：在 `PreToolUse` / `PostToolUse` / `Stop` 等事件上拦截、放行或补充反馈
- **MCP**：接入外部工具与服务

## 目录结构

```
oh-my-comate/
├── plugin.json   # 插件清单（必需）
├── skills/       # 技能：每个技能一个子目录，含 SKILL.md
├── agents/       # 子智能体：<agent-name>.md（YAML frontmatter + prompt）
├── hooks/        # hooks/hooks.json（事件驱动自动化）
├── rules/        # 规则：<rule-name>.mdr（YAML frontmatter + 规范）
├── mcps/         # MCP server 配置
└── README.md
```

只保留插件实际用到的组件目录；确定不需要的目录可连同 `.gitkeep` 一起删除。

## 安装 / 启用

Comate 会从以下目录自动发现插件——无需单独的注册步骤：

- 项目级：把本仓库复制或软链到 `<workspace>/.comate/plugins/oh-my-comate/`
- 个人级：复制或软链到 `~/.comate/plugins/oh-my-comate/`
- 远端：在 Comate 插件市场 UI 填写 git URL 安装

软链示例：

```bash
ln -s /Users/claubloom/codes/oh-my-comate ~/.comate/plugins/oh-my-comate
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
