# VS Code DB

在 VS Code 中管理数据库连接、浏览与编辑表数据、编写并执行 SQL。数据库引擎完全基于自研的 **.NET 11 (`net11.0`) `vscode-db-server`**，不再依赖任何第三方 sidecar。

![VS Code DB 界面预览](media/screenshot.png)

## 支持与要求

- **支持数据库**：PostgreSQL、MySQL / MariaDB、Oracle、SQL Server、ClickHouse、SQLite
- **运行环境**：桌面版 VS Code 1.93+；支持 macOS / Linux / Windows（ARM64、x64）
- **工作区信任**：受限工作区（Untrusted Workspace）不会启动数据库服务

## 核心功能

### 连接与工作区管理
- **多驱动连接表单**：独立连接配置页，测试连接使用隔离进程且失败时保留输入，支持复制连接、连接配色（如红色标识生产库，同步显示在树图标和状态栏）、备注与文件夹分组。
- **内置 SSH 隧道**：支持默认本地密钥、指定私钥和密码认证，需明确提供 SSH 用户名，不读取 OpenSSH config 或 agent，凭据存储在 VS Code SecretStorage，提供 **Test SSH Tunnel** 与未知主机指纹确认。
- **工作区连接作用域**：支持按工作区关联连接（**Choose Connection Scope…** / **Link Connections…**）、设置工作区默认连接（**Set as Workspace Default**），并按工作区记住各连接最近选择的 Schema。
- **Oracle 连接支持**：支持 Service Name、Easy Connect、TNS Alias 与完整 TNS 描述符；可通过 `vscode-db.oracleTnsAdmin` 或 `TNS_ADMIN` 指定 `tnsnames.ora` 目录。

### 连接和执行限制

- 扩展使用服务协议 v2。自行指定 `vscode-db.serverPath` 时请同步重新构建服务。SQLite 只打开已有文件，文件被移动后请更新路径。
- 其他窗口修改连接后，先回滚待处理事务，断开并刷新连接，再按新配置连接。迁入的手动事务配置首次执行前需明确启用 **Manual Commit**。
- SQL Server 和 Oracle 的只读配置支持浏览目录，禁用 GUI 自定义 SQL 和 Explain。SQL Server 暂不支持 Agent SQL。切换 SQL Server 或 ClickHouse 的执行环境受限时，请选默认值并在 SQL 中写明限定名。Oracle 通过 SSH 连接时请使用主机和端口，不能搭配 TNS 别名或完整描述符。
- 表格编辑十进制数请用小数点，不使用分组符。表格整页和 SQL 整批结果分别限制在约 32 MiB，包含 JSON 转义开销。超限时缩小页大小或减少列。批次中已返回的写入可能已提交，先检查执行结果再重试。

### 对象浏览器
- **完整对象树**：按连接 → Schema → 表 / 视图 → 字段展开，支持查看索引、主键/唯一约束、外键、触发器、存储过程/函数、序列、Oracle 包与表权限（**Grants**），对象定义以只读文档打开。
- **快速定位**：支持跨 Schema 模糊搜表（**Search Tables**）与树内过滤（**Filter Tables in Tree**）。
- **对象快捷操作**：支持查看/打开 DDL、生成 `SELECT` / `INSERT` / `UPDATE` / `DELETE` 脚本、复制限定名、表重命名 / Truncate / Drop（均预览 SQL 并确认），以及 PostgreSQL 建库/删库。

### 表和视图的选择

在 **Connections** 表树单击选择，双击或按 `Enter` 打开数据；单击左侧箭头展开字段。可以用 `Shift` 连选，或按 VS Code 的多选修饰键（默认 macOS `Cmd`，Linux/Windows `Ctrl`）点选。右击已选表或视图时，可以批量打开数据、查看 DDL、复制名称或限定名、复制 SELECT 脚本，同一连接下也能生成 ER 图。批量复制 SELECT 不执行 SQL。重命名、清空和删除仍限定单项。这些操作不改全局的 VS Code 列表设置。

### SQL 编辑器与控制台
- **Query Consoles 与文件绑定**：在 **Query Consoles** 侧栏管理持久 SQL 文件，普通 `.sql` 文件也可随时绑定连接与 Schema，冷启动自动恢复绑定状态。
- **多入口快捷切换 Schema**：通过 **VS Code DB: Switch Schema** 命令、编辑器顶部 CodeLens、右上角工具栏、右键菜单、左下角两段式状态栏或 Consoles 视图一步搜索并切换 Schema。
- **编辑与执行体验**：提供基于真实元数据的 Schema / 表 / 列 / 别名与关键字补全、原生 SQL 格式化（`Shift+Alt+F`）、选区浮动操作栏（Run Selection / Explain / Copy）、`:param` / `${param}` 参数收集弹窗，以及高危语句（无 `WHERE` 的 `DELETE` / `UPDATE`、`TRUNCATE`、`DROP`）执行前二次确认。
- **事务、历史与日志**：支持取消长查询、可写连接下的手动提交/回滚、按连接检索查询历史（**Browse Query History**），以及独立的 `VS Code DB: Database Log` 输出通道。

### 表数据与 SQL 结果工作台
- **表数据视图**：服务端分页、排序与组合筛选（等值、范围、前缀/包含、`NULL`），支持按外键跳转关联表记录（**Open referenced rows**）。
- **独立 SQL Results 面板**：按 SQL 文档自动切换与隔离，支持多结果标签（固定、重命名、批量关闭）、本地搜索/排序/筛选、列选择器、选区聚合统计（Count / Sum / Avg / Min / Max）、侧栏详情（**Record** / **Value** / **Aggregates**）与图表（柱状图、折线图）。
- **内联数据编辑**：在可写连接下支持表数据及单表 `SELECT` 结果编辑，支持改值、新增行、删除行、JSON 格式化校验、大窗口编辑、单格/单行撤销与显式提交。
- **多格式复制与导出**：支持导出或复制可见行、选中行及全部已捕获行为 CSV、TSV、JSON、Markdown、One-Row、SQL `INSERT` / `UPDATE` / `DELETE` 与 `WHERE` 子句。

### 诊断与可视化
- **Explain Plan**：按 `Cmd/Ctrl+Shift+E` 查看层级执行计划树与节点属性，支持复制为文本或 JSON。
- **ER 图**：基于真实外键自动布局，支持整库或选表生成、拖拽缩放、搜索高亮、双击打开表，以及导出 SVG 或 Mermaid `erDiagram`。
- **Schema Compare**：支持同库或跨库只读对比表、列、索引与外键差异，并生成只读迁移 SQL 预览（仅复制或打开到编辑器，不自动执行）。

## 快速开始

### 1. 安装扩展

- **VSIX 安装**：通过 VS Code 命令面板执行 **Extensions: Install from VSIX…** 安装构建好的 `.vsix` 包。
- **Windows**：在 **帮助 → 关于** 查看 VS Code 架构，选择 `win32-x64.vsix` 或 `win32-arm64.vsix` 结尾的安装包。包中已包含自带 .NET 运行时的 `vscode-db-server.exe`。
- **源码运行**：克隆仓库后执行依赖安装与构建（见下方[本地开发与验证](#本地开发与验证)），在 VS Code 中按 **F5** 启动扩展开发宿主。

### 2. 获取或构建数据库服务 (`vscode-db-server`)

扩展使用自研 `.NET 11` 单文件可执行程序 `vscode-db-server`。打包或源码开发时可通过 `npm run build:server` 直接生成到 `bin/v1.0.0/<os>-<arch>/`（优先加载内置二进制）。

如未内置或需自定义路径，可任选其一：
- 指定已有二进制：将 `vscode-db-server` 绝对路径填到 `vscode-db.serverPath`
- 配置镜像源：`vscode-db.downloadMirror`（支持 HTTPS 目录基址或包含 `{url}` 的模板，下载时校验 SHA-256）
- 手动重装：在命令面板运行 **VS Code DB: Download / Reinstall Sidecar**

### 3. 开始使用

1. 点击左侧活动栏 **VS Code DB** 图标，在 **Connections** 中点击 **+** 新建并测试连接（新建连接默认只读）。
2. 点击连接或 Schema 旁的终端图标打开 **SQL Console**，或直接点击表名浏览表数据。
3. 在 SQL 编辑器中按 `Cmd/Ctrl+Enter` 运行选区或当前语句，在底部 **SQL Results** 面板查看结果。

## AI Agent 接入（预览）

在可信本地工作区，可让 CLI、项目 Skill 和 STDIO MCP 共用 VS Code 已连接的数据库及 Sidecar，不必另启 DBHub。默认关闭，按工作区和连接单独授权。可查询元数据，并为经过单独授权的连接开启独立会话 SQL 读写；每条 SQL 必须在 VS Code 确认。见 [Agent 配置与命令](docs/AGENT.md)。

## 常用快捷键

| 场景 | macOS | Windows / Linux | 说明 |
| --- | --- | --- | --- |
| SQL 编辑器 | `Cmd+Enter` | `Ctrl+Enter` | 运行选区或光标所在 SQL |
| SQL 编辑器 | `Cmd+Shift+E` | `Ctrl+Shift+E` | 查看当前语句 Explain Plan |
| SQL 编辑器 | `Shift+Option+F` | `Shift+Alt+F` | 格式化 SQL |
| 结果 / 表网格 | `F2` / 双击 | `F2` / 双击 | 编辑可安全定位的普通单元格 |
| 结果 / 表网格 | `Shift+Enter` | `Shift+Enter` | 打开单元格大编辑窗口 |
| 结果 / 表网格 | `Cmd+Enter` | `Ctrl+Enter` | 提交暂存的数据变更 |
| 结果网格 | `Cmd+F` | `Ctrl+F` | 在当前页结果中搜索与过滤 |

## 配置项

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `vscode-db.serverPath` | `""` | 本地 `vscode-db-server` v1.0.0 可执行文件绝对路径 |
| `vscode-db.autoDownloadSidecar` | `true` | 首次使用时自动下载并校验固定版本 sidecar |
| `vscode-db.downloadMirror` | `""` | 下载 sidecar 的 HTTPS 镜像基址或 `{url}` 模板 |
| `vscode-db.oracleTnsAdmin` | `""` | 包含 `tnsnames.ora` 的目录绝对路径（修改后需停止 sidecar 生效） |
| `vscode-db.maxRows` | `200` | SQL 结果每页显示行数（1–500） |
| `vscode-db.captureRows` | `1000` | 单条 SQL 捕获的最大行数（1–5000；多语句批次共享 5,000 行上限） |
| `vscode-db.captureCellUnits` | `32768` | 单个单元格最多捕获的 UTF-16 字符单元数（512–262144） |
| `vscode-db.maxStatements` | `500` | 单次批量执行允许的最大 SQL 语句数（1–5000） |
| `vscode-db.confirmUnsafeStatements` | `true` | 可写连接执行无 `WHERE` 的 `DELETE` / `UPDATE`、`TRUNCATE`、`DROP` 前二次确认 |
| `vscode-db.promptParameters` | `true` | 执行含 `:param` 或 `${param}` 的 SQL 时弹窗收集参数 |
| `vscode-db.showEditorCodeLens` | `true` | 显示连接、Schema 切换和 SQL CodeLens |
| `vscode-db.showStatementCodeLens` | `true` | 在已绑定的 SQL 编辑器中，固定显示语句级 Run / Explain |

给 SQL 编辑器绑定连接后，Run / Explain 会固定在语句首行上方。点击只操作这条语句；打开文件和编辑 SQL 时按连接方言重新分段，拖选、移动光标或复制不会增删行。该解析不建立数据库连接。多条语句起始于同一行、文档超过 100,000 个 UTF-16 单元或超过 80 条语句时，不在对应行（或文档）显示固定按钮；仍可用编辑器工具栏、右键菜单和 Cmd/Ctrl+Enter 执行选区或光标所在语句。

## 安全与使用说明

- **凭据与本地存储**：数据库密码与 SSH 密钥口令仅保存在 VS Code SecretStorage，仅在调用时传递给本地 sidecar，不会回传到表单或写入项目仓库。连接配置、Console 文件与查询历史均存于扩展本地存储。请勿将凭据写入 SQL 或连接描述符。
- **只读与写入边界**：连接默认只读。使用可写连接，在自动提交模式下单独执行单表查询，双击普通单元格或按 `F2`，修改后点击 **Submit** 并确认。聚合和 JOIN 结果只读。
- **结果行定位**：优先使用完整主键。MySQL InnoDB 与 SQLite 普通表还支持完整的唯一索引（包括复合索引）。没有可用键时，单表 `SELECT *` 可用完整原行更新普通单元格，不能新增或删除行。此时可能需要扫描整表。保存时在事务内检查原值和匹配数，找不到唯一匹配、原值不符或结果被截断时请重新查询。没有稳定键时无法区分值完全相同的删除后重建行。
- **事务隔离**：PostgreSQL 的独立 SQL Console 支持各自隔离的手动事务；Oracle、MySQL 与 SQLite 的手动事务按连接共享。保存独立表数据编辑前请先结束 SQL 手动事务。
- **结果快照与导出**：SQL Results 基于单次执行的内存快照（受 `captureRows` 与 `captureCellUnits` 上限约束，超长单元格会标注截断，关闭扩展后释放）；表数据完整 CSV 导出采用分批读取、可取消，不提供事务一致性快照。
- **工作区连接行为**：**Remove from Workspace** 仅解除当前工作区的关联与 SQL 绑定，保留全局连接、Console 与历史；**Delete Connection from All Workspaces…** 会彻底删除共享连接与凭据。

## 本地开发与验证

开发与打包需要 **Node.js 22+** 与 **.NET 11 SDK**。以下 npm 命令可直接在 Windows PowerShell 7、macOS 和 Linux 下运行。可通过 `DOTNET_BIN` 指定 SDK 的 `dotnet` 可执行文件路径。

```sh
npm ci
npm run build:server     # 编译发布自研 .NET 11 vscode-db-server 单文件二进制
npm run check            # TypeScript 类型检查
npm run build            # 构建扩展与 Webview 资源
npm run test:server      # 运行 .NET 11 服务端单元测试
npm run package          # 打包 .vsix
```

`npm run package` 默认构建本机架构。使用 `npm run package -- win-x64` 或 `npm run package -- win-arm64` 指定 Windows 目标，生成的 VSIX 位于 `artifacts/`。

[Sidecar 性能基准](docs/benchmarks/README.md) 记录了 MySQL、SQLite 和 Oracle 的实测耗时及复测方法。

运行集成测试和 VS Code 宿主测试时，请先将 `sqlite3` 命令行工具加入 `PATH`。Windows 下执行完 `npm run build:server` 后，可在 PowerShell 7 中运行以下命令（ARM64 将 `windows-x86_64` 换成 `windows-aarch64`）。

```powershell
$env:VSCODE_DB_SERVER_BINARY = (Resolve-Path .\bin\v1.0.0\windows-x86_64\vscode-db-server.exe).Path
npm test
npm run test:host
```

macOS / Linux：

```sh
npm test
VSCODE_DB_SERVER_BINARY=/path/to/vscode-db-server npm test
VSCODE_DB_SERVER_BINARY=/path/to/vscode-db-server npm run test:host
```

提供自研 `vscode-db-server` 时，集成测试会使用临时 SQLite 数据库验证分页、筛选、DDL、写入、事务提交/回滚、Agent 原生隔离会话与长查询取消；扩展宿主测试会验证连接表单、SQL Console、结果面板与表数据视图（可通过 `VSCODE_EXECUTABLE` 指定本机 VS Code 路径）。MySQL 与 Oracle 的 CI 验证使用临时容器，不连接业务库。

---

自研数据库服务源码位于 `server/` 目录，基于 .NET 11 与官方/主流数据库驱动实现。
