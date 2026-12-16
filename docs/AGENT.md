# 用 CLI、Skill 或 MCP 接入 VS Code DB

三个入口共用当前 VS Code 窗口里的数据库连接和 OpenIDEA Sidecar。不需要启动 DBHub，不用给 Agent 单独保存数据库密码，也不会启动另一份数据库服务。

## 启用

1. 打开一个可信的本地单文件夹工作区（macOS 或 Linux）。浏览器版、VS Code Remote、Windows 和多根工作区暂不支持。
2. 在 VS Code 用户设置中开启 `vscode-db.agent.enabled`（默认关闭）。它不是仓库可以代为启用的工作区设置。
3. 在扩展里关联并连接一条只读连接，运行 **VS Code DB: Manage Agent Connections**，只勾选希望在当前工作区向本机 Agent 开放的连接。写权限连接、未关联连接和未授权连接不会出现在 Agent 列表中。
4. 运行 **VS Code DB: Install Agent CLI**。安装到 `~/.local/bin/vscode-db`，需要 Node.js 20+。如果该目录不在 `PATH`，可直接使用绝对路径。安装不会覆盖同名的非托管程序，也不会打开 Agent Gateway。
5. 保持 VS Code 窗口和 GUI 中的数据库连接处于打开状态。CLI 不会自动连接、索取密码或启动另一份 Sidecar。

## CLI

在工作区根目录运行；也可以通过 `--workspace /absolute/path` 显式选择窗口。元数据操作必须显式传 `--connection <id>`；`context` 会提示获准的默认连接，但不会替你选库。

```sh
vscode-db status
vscode-db context --json
vscode-db connections
vscode-db schemas --connection <id>
vscode-db tables --connection <id> --schema <schema>
vscode-db search --keyword services --connection <id>
vscode-db describe --schema <schema> --table <table> --connection <id>
```

成功输出 JSON 到 stdout，错误信息去 stderr，便于脚本区分。Agent 可以使用 [仓库自带的 Skill](../skills/vscode-db/SKILL.md)。它只说明如何使用 CLI/MCP，不会读取连接密码或自行连库。

## MCP

这是同一个 CLI 的 STDIO 模式，显式指定工作区，且只发布预览版支持的元数据工具。可将以下示例加入支持 STDIO 的 MCP 客户端，路径替换为实际绝对路径：

```json
{
    "mcpServers": {
        "vscode-db": {
            "command": "/home/me/.local/bin/vscode-db",
            "args": ["mcp", "--workspace", "/absolute/path/to/project"]
        }
    }
}
```

## 预览版边界

- **不执行 SQL、Explain 或写入**。GUI 的“只读”标记不会证明数据库角色的授权，现有 Sidecar RPC 也没有为 Agent 提供可验证的独立只读事务。不能用 SQL 前缀判断替代这个边界。
- **只用本机、同一用户的 Unix socket**，没有 TCP 或公网监听。私有目录、socket 文件权限及令牌用于隔离其他系统用户和错误的连接请求，不能隔离同一操作系统用户下有文件访问权限的程序。工作区选择和允许列表也不是 OS 沙箱。
- 元数据结果有上限，不导出密码、SSH 配置或 SecretStorage。可在 **Manage Agent Connections** 中撤销授权，或关闭全局设置。退出该 VS Code 窗口会关闭 Gateway。
- 未开放 Agent SQL 前，保留原有 GUI 查询功能。不要为了让 Agent 查库而把 GUI 的工作凭据交给它。
