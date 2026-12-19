# 用 CLI、Skill 或 MCP 接入 VS Code DB

三个入口共用 VS Code 已保存的数据源配置和自研 `.NET 11` `vscode-db-server` 进程。元数据沿用 GUI 已连接的来源；自定义 SQL 使用服务端原生的独立 Agent 会话（`db_agent_execute`）。不需要启动 DBHub，不用给 Agent 单独保存数据库密码，也不会启动另一份数据库服务。

## 启用

1. 在 Windows、macOS 或 Linux 桌面版 VS Code 打开一个可信的本地单文件夹工作区。
2. 在 VS Code 用户设置中开启 `vscode-db.agent.enabled`（默认关闭）。它不是仓库可以代为启用的工作区设置。
3. 在扩展里把目标连接关联到当前工作区。**VS Code DB: Manage Agent Connections** 单独授予元数据访问；**VS Code DB: Manage Agent SQL Permissions** 单独授予可用的 SQL 模式。需要写入时，只为明确选定的可写开发连接授予 Write，不要给生产连接打开。
4. 运行 **VS Code DB: Install Agent CLI**，需要 Node.js 20+。Windows 安装到 `%USERPROFILE%\AppData\Local\vscode-db\bin\vscode-db.cjs`，macOS 和 Linux 安装到 `~/.local/bin/vscode-db`。安装不会覆盖同名的非托管程序，也不会打开 Agent Gateway。
5. 保持 VS Code 窗口开启。使用元数据时，先在 GUI 连接获准的数据源；运行 SQL 时，插件在当前 Sidecar 内创建并关闭自己的短会话。为需要密码的连接先在 VS Code 保存密码，CLI 不接受数据库凭据。

## CLI

在工作区根目录运行；也可以通过 `--workspace /absolute/path` 显式选择窗口。执行或浏览都必须显式传 `--connection <id>`；`context` 会提示获准的默认连接，但不会替你选库。

Windows PowerShell 7 中可先定义以下会话函数，再执行下方 `vscode-db` 命令。

```powershell
function vscode-db { node "$env:USERPROFILE\AppData\Local\vscode-db\bin\vscode-db.cjs" @args }
vscode-db status
```

```sh
vscode-db status
vscode-db context --json
vscode-db connections
vscode-db schemas --connection <id>
vscode-db tables --connection <id> --schema <schema>
vscode-db search --keyword services --connection <id>
vscode-db describe --schema <schema> --table <table> --connection <id>
```

成功输出 JSON 到 stdout，错误信息去 stderr，便于脚本区分。

### 自定义 SQL

用 `vscode-db connections` 查看 `sqlRead` / `sqlWrite`。只有单独批准的模式才可用。以下都是开发夹具示例：

```sh
# 仅用于已授权且具备数据库强制只读模式的连接
vscode-db query --connection fixture-ro --sql 'SELECT id, amount FROM amounts' --limit 20
# Write 授权允许有写入能力的自定义 SQL，包括 SELECT 和 DML。
vscode-db query --connection fixture-dev --write --sql 'UPDATE amounts SET amount=130 WHERE id=1'
# 从 stdin 传入，避免把 SQL 放进命令行历史。
printf '%s\n' 'SELECT amount FROM amounts' | vscode-db query --connection fixture-dev --write --sql-stdin
```

每次请求只接受一条 SQL（最多 4,096 UTF-16 单元 / 16 KiB，默认返回 50 行，最多 100 行）。VS Code 显示连接与原始 SQL，由用户确认后执行。部分 SQL 会自动提交；取消不等于回滚。若返回 `OUTCOME_UNKNOWN`，先核对数据库，不要重试。SQL 可能记录在本机 Sidecar 查询历史；不要把密码或令牌放进 SQL。多条脚本、跨请求事务和 Explain 暂不开放。

Agent 可以使用 [仓库自带的 Skill](../skills/vscode-db/SKILL.md)。它只说明如何使用 CLI/MCP，不会读取连接密码或自行连库。

## MCP

这是同一个 CLI 的 STDIO 模式。显式指定工作区；`db_query` 使用同样的连接授权、窗口审批和隔离，写入需传 `mode: "write"`。可将以下示例加入支持 STDIO 的 MCP 客户端，路径替换为实际绝对路径：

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

Windows 客户端将 `command` 设为 `node`，将 `args` 设为 `["C:\\Users\\me\\AppData\\Local\\vscode-db\\bin\\vscode-db.cjs", "mcp", "--workspace", "E:\\project"]`，替换为实际安装路径和工作区路径。

## 预览版边界

- **不共用 GUI 事务。** 执行时 `vscode-db-server` 通过原生 `db_agent_execute` 打开一条完全独立的短生命周期数据库连接（只读模式下同时开启数据库/驱动级只读事务），完成后立即释放；不会提交、回滚或释放 GUI 的事务，也不会向磁盘写入临时配置或凭据。授权绑定原始保存的数据源，变更配置须重新批准。数据库账号仍须最小授权。
- **只读能力与写授权不同。** 具备数据库/驱动端强制只读语义的驱动（SQLite、PostgreSQL、MySQL/MariaDB、Oracle、ClickHouse）支持原生隔离只读会话（Read）；SQL Server 仅支持路由提示（`ApplicationIntent=ReadOnly`），不保证数据库端只读，因此只读模式 fail-closed 拒绝。所有 6 种驱动在非只读配置且明确单独授权后均支持独立可写会话（Write）。最终能力还取决于连接本身和数据库账号权限。
- Windows 使用本机命名管道，令牌目录继承用户配置文件的访问权限，客户端发送请求前验证服务端身份。macOS 和 Linux 使用私有目录中的 Unix socket。同一操作系统用户下能读取令牌的程序可以访问已授权的内容。
- 元数据结果有上限，不导出密码、SSH 配置或 SecretStorage。可在 **Manage Agent Connections** 中撤销授权，或关闭全局设置。退出该 VS Code 窗口会关闭 Gateway。
- 现有 GUI 查询与事务流程保持不变。此改造不要求另起 DBHub，也不改变 Sidecar 的固定版本。
