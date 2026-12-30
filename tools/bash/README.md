# Bash 控制

为 `run_command`（模型侧名称 `Bash`）补充三个控制点，避免模型用固定 `sleep` 或串行等待消耗时间。

## 行为

- **拒绝固定 sleep 前缀**　命令以 `sleep N;` / `sleep N &&` / `sleep N` 开头时，在执行前直接拒绝，不产生副作用。返回文本提示改用 `run_in_background` 加 `WaitTask`，或带提前退出条件的 readiness loop，例如 `for i in $(seq 1 30); do <check> && break; sleep 1; done`。循环体内的 `sleep` 不受影响。
- **`timeout_ms`**　`Bash` 可选的整数毫秒上限。到期后终止整个进程组，结果标记 `timedOut: true`、`state: 'failed'`，文本以 `Command timed out after Nms and was terminated.` 开头。前台命令、被提升到后台的前台命令和 `run_in_background` 命令都生效；后台命令超时后输出文件和任务状态同样记录。
- **`WaitTask` 工具**　参数 `task_id` 必填，`timeout_ms` 可选（默认 30000，最大 600000）。任务提前结束立即返回，超时返回 `still running` 和当前输出尾部（最多 4 KiB）。等待超时不会停止任务，需要时用 `StopTask`。`wait_task` 只跟踪 Bash 命令任务。

## 本地构建与验证

集成在 [scripts/omc.command](../../scripts/omc.command) 中，在 Skill 安装之后修改独立副本里的 SDK 和 Agent 工具装配。

```bash
npm test                                       # 包含工具层单元测试
bash tools/read/build.sh --check               # 校验 Read 源文件
bash scripts/omc.command check                 # 校验 Read、Skill 和 Bash 依赖的源文件
bash scripts/omc.command build                 # 构建包含 Read、Skill 和 Bash 控制的副本
bash scripts/omc.command verify                # 运行 Read、Bash 和 Skill 回归
```

`tools/bash/verify.mjs` 会加载本地 Agent 的工具装配，核对 `Bash` / `WaitTask` 声明，并用真实子进程验证固定 sleep 拒绝、`timeout_ms` 终止、后台任务完成等待和等待超时。声明与名称映射需要 SDK 声明目录、`tools/builtin/index.js`、`tools/builtin/catalog/names.js`、`policy/tool-declarations.js`、`policy/tool-selection.js` 和 Agent `dist/tools.js` 的已知版本，安装脚本会按 SHA-256 校验并拒绝未知版本。
