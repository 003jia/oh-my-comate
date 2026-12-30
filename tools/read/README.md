# Read 文本分页

每页最多 **48 KiB**，按 UTF-8 字节计，包含行号、标签和末尾的 `<metadata>`。原有的访问审批、文件快照和 5 MiB 输入上限仍然生效。分页限制的是返回给模型的内容，宿主仍会读取整个文件。图片和电子表格沿用原有预览。

首次调用只需传入 `file_path`。如需限定范围，`offset` 为起始行号，`limit` 为行数。两者从 1 开始。收到 `partial` 后，如需继续，保留文件路径并原样传回 `next` 的全部字段。超长行的 `column` 从 1 开始，按 Unicode 码点计数。收到 `complete` 表示已读完请求范围，只有 `eof: true` 才表示到达文件末尾。

## 独立测试

在仓库根目录运行，无需安装 iDev 或 SDK。

```sh
node --test tools/read/*.test.mjs
```

## 本地构建和离线验证

已验证 macOS 上的 Comate 4.13.4。需要 Node.js 22.19 或更高版本、Bash、`patch` 和 `shasum`。构建只修改新副本，沿用本地安装的依赖。安装文件校验不符或输出目录已有 `agent` 时会停止。

```sh
bash tools/read/build.sh --check
bash tools/read/build.sh
node tools/read/verify.mjs
node tools/read/engine.mjs
```

`--check` 仅核对源文件，默认从 `/Applications/iDev.app` 定位。可设置 `IDEV_APP` 指定应用位置，或设置优先级更高的 `COMATE_AGENT_HOME` 指向原始 `comate-agent` 目录。

默认输出到仓库根目录下的 `.local/read48/agent`。如需另存，在构建和验证前设置 `READ48_HOME` 指向新的父目录。验证脚本也可直接用 `READ48_SDK` 指向已构建副本中的 `agent/node_modules/@comate/agent-sdk/dist`，该设置优先于 `READ48_HOME`。
