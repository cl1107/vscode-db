# VS Code DB

在 VS Code 里管理连接、浏览和编辑表数据、写 SQL。数据库操作直接复用 [OpenIDEA 官方 v0.1.57](https://github.com/l0ng-ai/openidea/releases/tag/v0.1.57) 的 Rust sidecar，扩展只负责 VS Code 交互，不需要打开 OpenIDEA 桌面程序。

## 安装与启动

需要桌面版 VS Code 1.93+。目前使用 OpenIDEA 官方 macOS / Linux sidecar（ARM64、x64），没有 Windows 原生后端。开发和打包需要 Node.js 22+。

```sh
npm ci
npm run sidecar:install  # 下载固定版本，核对上游 SHA-256
npm run check
npm run build
```

打开本仓库按 **F5** 启动扩展开发宿主，也可以 `npm run package` 后用 **Install from VSIX…** 安装。VSIX 本身不包含 sidecar，首次打开 Connections 视图或执行数据库命令时会自动检查并下载官方 v0.1.57 sidecar（含进度显示与 SHA-256 校验，默认开启 `vscode-db.autoDownloadSidecar`）。如网络访问 GitHub 较慢，可配置 `vscode-db.downloadMirror`（支持 HTTPS 目录基址或 `{url}` 模板），或随时执行命令 **VS Code DB: Download / Reinstall Sidecar**；如果已自行安装 v0.1.57，可将绝对路径填到 `vscode-db.serverPath`。

## 日常使用

### v0.4 对齐 OpenIDEA 的核心数据库工作流

- **SQL Console 快捷切换 Schema 与 Consoles 视图**：新增独立命令 **VS Code DB: Switch Schema**，已绑定连接的 Console 可一步弹出 Schema 模糊搜索列表（标记当前项、MySQL/ClickHouse/SQLite 默认库提示、内置缓存与一键刷新，并附带切换连接入口，不绑定默认快捷键）。支持从 SQL 编辑器顶部 **CodeLens**（`连接名 | Schema: xxx | Run`，可通过 `vscode-db.showEditorCodeLens` 开关）、编辑器右上角工具栏图标/右键菜单、左下角**两段式状态栏**（连接与 Schema 独立点击）及 **Query Consoles** 侧边栏视图直接切换；底部面板的 **SQL Results**、**Explain Plan** 与执行进度条同步展示当前 `连接名 · schema`，并支持冷启动自动恢复已绑定连接状态。
- **表搜索、树过滤与网格多格式复制**：Connections 视图支持 **Search Tables**（跨 Schema 模糊检索表/视图并直达表数据或 DDL）与 **Filter Tables in Tree**；表格与结果网格内置列选择器、选区聚合统计（Count / Sum / Avg / Min / Max）及多格式复制菜单（TSV / CSV / One-Row / SQL `INSERT`・`UPDATE`・`DELETE` / JSON / Markdown）。
- **外键记录导航**：在表格中选中一行，点击 **Open referenced rows** 打开按外键值筛选的目标表。存在多个可用外键时可选择目标，原表页保留。SQLite 支持单列外键。
- **驱动、颜色与 SSH 隧道**：连接表单新增 **SQL Server** 和 **ClickHouse** 驱动，支持连接配色（如红色标识生产库，同步显示在树图标和状态栏）、备注，以及内置 **SSH 隧道**（支持 OpenSSH config/agent、私钥和密码，凭据存在 SecretStorage，内置 **Test SSH Tunnel** 与未知主机指纹信任确认）。支持 **Duplicate Connection** 快速复制连接配置。
- **连接分组与 PostgreSQL 库管理**：支持在 Connections 视图新建、重命名、删除文件夹并移动连接；PostgreSQL 连接支持新建和删除数据库（预览 SQL 并弹窗确认）。
- **Explain Plan（执行计划）**：SQL 编辑器按 `Cmd/Ctrl+Shift+E` 或标题栏图标即可查看层级执行计划树与节点属性，支持复制为文本或 JSON。
- **ER 图（交互式 SVG + Mermaid）**：在 Schema 或表节点右键 **Show ER Diagram**，基于真实外键自动布局，支持拖拽、缩放、高亮搜索、双击打开表，以及导出 **SVG** 或 **Mermaid `erDiagram`**。
- **只读 Schema Compare（结构对比）**：在 Schema 节点右键 **Compare Schemas**，支持同库或跨库对比表、列、索引与外键差异，并生成只读迁移 SQL 预览（仅复制或打开到编辑器，不自动执行）。
- **SQL 格式化、参数与高危语句保护**：注册原生 VS Code SQL 格式化（`Shift+Alt+F`）；执行含 `:param` / `${param}` 的 SQL 时自动弹窗收集参数（`vscode-db.promptParameters`）；可写连接执行无 `WHERE` 的 `DELETE/UPDATE`、`TRUNCATE`、`DROP` 前二次确认（`vscode-db.confirmUnsafeStatements`）。
- **对象快捷操作与表权限**：表节点支持 **Copy Qualified Name**、**Generate SQL Script…**（SELECT / INSERT / UPDATE / DELETE / DDL）、**Rename / Truncate / Drop**（均预览 SQL 并确认），对象树新增 **Grants** 权限节点，支持清空查询历史。
- **Database Log 与多格式结果导出**：独立的 `VS Code DB: Database Log` 输出通道记录连接、查询耗时、取消、执行计划与事务变更；SQL Results 新增 **Copy Markdown**、**Copy JSON** 与 **Export JSON**。

### v0.3 结果与对象工具

- **SQL 选区操作**：选中一段 SQL，点击选区上方的 **Run Selection** 执行、**Explain** 查看第一条语句的执行计划或 **Copy** 复制原文。取消选择后操作栏隐藏。可通过 `vscode-db.showSelectionCodeLens` 单独关闭。
- **SQL Results**：面板随 SQL 编辑器切换，也可通过左上角搜索并选择 SQL 文档。**Output** 显示该文档的执行记录，每个查询结果都有独立标签。点击 **Pin Tab** 保留当前结果，双击标签重命名，右键可关闭当前、其他或全部结果。**Browse Query History** 可按连接选择并重新打开 SQL。
- **结果编辑**：在可写连接中执行包含完整主键的单表 `SELECT`，双击非主键单元格或按 F2 编辑。Enter 暂存，Tab 切换，Esc 取消当前编辑，Shift+Enter 打开大窗口。JSON 支持格式化和校验。点击 **Add Row** 新增行，右键删除、恢复或撤销选中行。点击 **Submit** 或按 Cmd/Ctrl+Enter 确认提交变更行，保存后自动重查。手动事务、只读连接和截断值保持只读。
- **结果查看**：点击列名选中整列，点击箭头排序，点击漏斗按值筛选。Cmd/Ctrl+F 支持大小写、整词、正则表达式和匹配行过滤。侧栏可切换 **Record**、**Value** 和 **Aggregates**，支持移到底部。**Chart** 可选择坐标轴、聚合方式和柱状图或折线图。搜索、排序、筛选与图表使用当前页的本地数据。
- **结果导出**：**Export Data** 可预览并复制或保存可见行、选中行或全部已捕获行。支持 CSV、TSV、JSON、SQL Inserts、SQL Updates、SQL Deletes、Where Clause、Markdown、One-Row。CSV、TSV 和 Markdown 支持列名、行号和转置。翻页与导出使用内存快照。
- **结果上限**：`vscode-db.captureRows` 默认捕获每条 1,000 行；`vscode-db.maxRows` 默认每页 200 行。单元格默认捕获 32,768 个 UTF-16 单位（`vscode-db.captureCellUnits`），被截断会标注。CSV 可导出一页或全部已捕获行，不等于导出上限之外的数据库结果。隐藏面板会保留快照，点击结果栏的 × 可清除当前文档的全部结果。退出扩展后快照会释放。
- **Database Objects**：在 Schema 下查看可用的过程／函数、Oracle 包和序列；在表下查看索引、约束、外键和触发器。定义或元数据以只读文档打开。
- **表格**：组合筛选用服务器执行；支持等值、范围、字面前缀／包含与 NULL 条件。点击或按 Shift 扩大选区，复制为 TSV 或按方言生成 INSERT；生成的语句只复制，不执行。可单独撤销一个单元格或一行的暂存修改。

其余差距、实施次序和每阶段验收条件见 [路线图](docs/ROADMAP.md)。


| 阶段 | 功能入口 |
| --- | --- |
| P0 连接 | 左侧 **Connections → +**。表单内可以反复点 **Test Connection**，失败会保留输入。测试使用独立后端进程，不影响已有查询或事务；可不测试直接保存。已有连接点笔形图标编辑。默认只读，可明确切为可写。 |
| P1 对象树 | 展开连接，按 Schema → 表／视图 → 字段查看结构。 |
| P2 SQL Console | 在某个连接或 Schema 上点击终端图标，或在 **Query Consoles** 视图管理持久 SQL 文件。编辑器顶部 CodeLens、右上角工具栏图标、两段式状态栏与 Consoles 视图均可一步快捷切换 Schema；普通 SQL 文件也可绑定。按 `Cmd/Ctrl+Enter` 执行选区或光标所在语句，在底部面板查看结果、错误或受影响行数。 |
| P3 表数据 | 点击表名打开表格。支持服务端分页、排序和组合筛选。 |
| P4 SQL 编辑 | 已连接的 SQL 文件提供 Schema、表、列、别名与关键字补全。可取消长查询；在可写连接的 Console 中，用命令面板切手动提交、提交或回滚。 |
| P5 编辑与导出 | 表格可暂存改单元格、新增和按主键删除，检查后显式保存。可查看 DDL，导出当前页或全部筛选结果为 CSV。 |
| P6 | 已补齐：SSH 隧道、Explain Plan 执行计划、ER 图、Schema Compare、SQL 格式化/参数/高危保护、连接分组与 Database Log；暂不做 MyBatis 支持。 |

表格写入默认禁止；只有普通表和显式可写的连接才启用。修改或删除已有行需要完整主键。编辑支持常见文本和精确数值类型。保存前对照当前行做一次复查，但复查和写入不是原子的，不可取代数据库并发控制。完整 CSV 导出分批读取、可取消，不提供事务一致性快照。SQL 结果基于单次执行的快照，与表格分页分开。

PostgreSQL 的独立 SQL Console 可隔离手动事务；Oracle、MySQL、SQLite 的手动模式按连接共享。请结束 SQL 手动模式后再保存独立表格改动。受限工作区不会启动 sidecar。

### Oracle

连接表单支持 Service Name、Easy Connect、TNS alias 和完整 TNS 描述符。使用 alias 时，在用户设置 `vscode-db.oracleTnsAdmin` 指定 `tnsnames.ora` 所在目录，也可用启动环境中已配置的 `TNS_ADMIN`。可以从 DataGrip 复制不含密码的 `ADDRESS_LIST` / `SERVICE_NAME` 描述符。接公司环境时请先使用测试库只读账号；不同版本及 Oracle Net 策略需单独验收。

### 工作区连接

打开项目后，**Connections** 默认显示全部已保存连接。点击标题栏的 **Choose Connection Scope…**，选择 **Link Connections…** 批量关联，也可以右键单个连接进行关联。新建或复制连接时，默认勾选 **Link to workspace**。关联后自动切换到当前工作区，再次打开时保留上次的视图。多根工作区共用一组关联。

- 右键已关联的连接，选择 **Set as Workspace Default**。新建 SQL Console 时自动使用默认连接。未绑定的 SQL 文件首次运行时仍需选择连接，默认连接排在首位。
- 每个工作区按连接记住最近一次手动选择的 Schema。新建 Console 和首次运行时选定连接的 SQL 文件会使用它，已有文件保留各自的绑定。
- **Remove from Workspace** 解除当前工作区的关联和 SQL 绑定，保留 Console 文件、查询历史及全局连接。移除最后一个连接后，工作区视图保持为空。**Delete Connection from All Workspaces…** 会删除共享连接和凭据。编辑连接或分组也会影响其他工作区。
- 切换到 **All Connections** 可以使用其他连接。两个视图共用当前工作区的 SQL 文件绑定、Console 和查询历史。清空历史仅影响当前工作区的所选连接。

升级前的 SQL 绑定、Console 和查询历史保留在全局存储，可在未打开文件夹的 VS Code 窗口访问。各工作区从独立的空记录开始。

### 本地存储

密码留在 VS Code SecretStorage，只在调用时发给本地 sidecar，不回传到网页表单。连接配置、SQL Console 和查询历史存在扩展的本机存储中，不进入你的项目。不要把凭据写进 SQL 和连接描述符。

## 验证

```sh
npm test
OPENIDEA_SERVER_BINARY=/path/to/openidea-server npm test
OPENIDEA_SERVER_BINARY=/path/to/openidea-server npm run test:host
```

有真实 sidecar 时，测试会使用临时 SQLite 文件验证分页、筛选、DDL、写入、回滚、提交和长查询取消。扩展宿主测试会打开连接表单、SQL Console、结果和表格。MySQL 及 Oracle 的 CI 测试使用临时容器，不使用业务库。可用 `VSCODE_EXECUTABLE` 指定本机的 VS Code 程序。

本项目与 OpenIDEA 官方无隶属关系；上游程序单独获取，源码未复制到本仓库。
