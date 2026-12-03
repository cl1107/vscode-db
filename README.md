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

打开本仓库按 **F5** 启动扩展开发宿主，也可以 `npm run package` 后用 **Install from VSIX…** 安装。VSIX 本身不包含 sidecar。如果自行安装了 v0.1.57，可将其绝对路径填到用户设置 `vscode-db.serverPath`。

## 日常使用

### v0.3 结果与对象工具

- **SQL Results**：每个 SQL 文档一个结果页。点 **Pin result** 保留本轮结果，重跑只替换未固定结果。多语句按语句切换。翻页、查看长值和 CSV 导出基于同一次执行的内存快照，不会重新执行 SQL。**Browse Query History** 按连接选择并重新打开 SQL，不自动执行。
- **结果上限**：`vscode-db.captureRows` 默认捕获每条 1,000 行；`vscode-db.maxRows` 默认每页 200 行。单元格默认捕获 32,768 个 UTF-16 单位（`vscode-db.captureCellUnits`），被截断会标注。CSV 可导出一页或全部已捕获行，不等于导出上限之外的数据库结果。关闭结果页或退出扩展后不保留快照。
- **Database Objects**：在 Schema 下查看可用的过程／函数、Oracle 包和序列；在表下查看索引、约束、外键和触发器。定义或元数据以只读文档打开。
- **表格**：组合筛选用服务器执行；支持等值、范围、字面前缀／包含与 NULL 条件。点击或按 Shift 扩大选区，复制为 TSV 或按方言生成 INSERT；生成的语句只复制，不执行。可单独撤销一个单元格或一行的暂存修改。

其余差距、实施次序和每阶段验收条件见 [路线图](docs/ROADMAP.md)。


| 阶段 | 功能入口 |
| --- | --- |
| P0 连接 | 左侧 **Connections → +**。表单内可以反复点 **Test Connection**，失败会保留输入。测试使用独立后端进程，不影响已有查询或事务；可不测试直接保存。已有连接点笔形图标编辑。默认只读，可明确切为可写。 |
| P1 对象树 | 展开连接，按 Schema → 表／视图 → 字段查看结构。 |
| P2 SQL Console | 在某个连接或 Schema 上点击终端图标。Console 是持久保存的原生 SQL 文件，状态栏可切换连接和 Schema；普通 SQL 文件也可绑定。按 `Cmd/Ctrl+Enter` 执行选区或光标所在语句，在右侧看结果、错误或受影响行数。 |
| P3 表数据 | 点击表名打开表格。支持服务端分页、排序和组合筛选。 |
| P4 SQL 编辑 | 已连接的 SQL 文件提供 Schema、表、列、别名与关键字补全。可取消长查询；在可写连接的 Console 中，用命令面板切手动提交、提交或回滚。 |
| P5 编辑与导出 | 表格可暂存改单元格、新增和按主键删除，检查后显式保存。可查看 DDL，导出当前页或全部筛选结果为 CSV。 |
| P6 | 暂不做：SSH 隧道、执行计划、MyBatis 支持。 |

表格写入默认禁止；只有普通表和显式可写的连接才启用。修改或删除已有行需要完整主键。编辑支持常见文本和精确数值类型。保存前对照当前行做一次复查，但复查和写入不是原子的，不可取代数据库并发控制。完整 CSV 导出分批读取、可取消，不提供事务一致性快照。SQL 结果基于单次执行的快照，与表格分页分开。

PostgreSQL 的独立 SQL Console 可隔离手动事务；Oracle、MySQL、SQLite 的手动模式按连接共享。请结束 SQL 手动模式后再保存独立表格改动。受限工作区不会启动 sidecar。

### Oracle

连接表单支持 Service Name、Easy Connect、TNS alias 和完整 TNS 描述符。使用 alias 时，在用户设置 `vscode-db.oracleTnsAdmin` 指定 `tnsnames.ora` 所在目录，也可用启动环境中已配置的 `TNS_ADMIN`。可以从 DataGrip 复制不含密码的 `ADDRESS_LIST` / `SERVICE_NAME` 描述符。接公司环境时请先使用测试库只读账号；不同版本及 Oracle Net 策略需单独验收。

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
