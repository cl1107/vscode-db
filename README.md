# VS Code DB

在 VS Code 中浏览数据源和执行 SQL。底层直接运行 **OpenIDEA 官方 `openidea-server`**，不重新实现驱动，不需要打开 OpenIDEA 界面。

## 快速开始

需要 Node.js 22+ 和桌面版 VS Code 1.93+。官方 sidecar 提供 macOS、Linux 的 ARM64/x64 构建；本项目首轮实测是 macOS ARM64。Windows 原生尚不支持。

```sh
npm ci
npm run sidecar:install       # 下载固定版本并核对上游提供的 SHA-256
npm run check
npm run build
```

在 VS Code 打开本仓库，按 **F5** 启动扩展开发宿主。也可以执行 `npm run package`，从 VS Code 的 **Install from VSIX…** 安装生成的包。VSIX 不包含或自动下载上游二进制；如果已经单独下载了经过校验的 `openidea-server v0.1.57`，可以把其绝对路径填到用户设置 `vscode-db.serverPath`。

1. 命令面板运行 **VS Code DB: Check Sidecar**。
2. 左侧活动栏打开 **VS Code DB**，从 **Connections** 的 **+** 添加连接。首次可选一个现有 SQLite 文件。
3. 展开连接，浏览 Schema、表和字段；或打开 `.sql` 文件，按 **⌘↵**（其他平台 **Ctrl+Enter**），选数据源执行选中 SQL，没有选区则执行光标所在语句。
4. 结果显示在右侧。预览每语句默认 200 行，最多 500 行；超长单元格截断。SQL NULL 与空字符串分别显示，数字不转换成 JavaScript Number。

### Oracle

数据库项可以填写 **Service Name**、`//host:port/service`、完整 **TNS descriptor**（例如已有 DataGrip 的带 `ADDRESS_LIST` / `SERVICE_NAME` 的配置），或 TNS alias。使用 alias 时，在用户设置中把 `vscode-db.oracleTnsAdmin` 指向放有 `tnsnames.ora` 的目录。先用测试库的**只读数据库账号**验证，不要把生产连接串、密码或查询数据提交到仓库。

目前未连真实 Oracle、MySQL 或 PostgreSQL 环境。Oracle 用的是 OpenIDEA 自身的 Rust 驱动，不能把 `node-oracledb` 的 Thin/Thick 结论直接套用。已有 Oracle 环境请先查：

```sql
SELECT 1 FROM dual;
SELECT 9007199254740993 AS exact_num, CAST(NULL AS VARCHAR2(1)) AS null_value FROM dual;
```

再展开一张有权限的表，核对字段。兼容性取决于目标库版本、Oracle Net 设置和驱动支持。

## 实现

- **Extension Host**：TypeScript、VS Code 原生树和编辑器命令。
- **Sidecar**：固定到 [OpenIDEA v0.1.57](https://github.com/l0ng-ai/openidea/releases/tag/v0.1.57) / 协议 4。通过 `vscode-jsonrpc` 走 stdin/stdout 的 Content-Length 帧，直接用 OpenIDEA 的数据源、SQL 拆分、执行、元数据及结果释放接口。
- **结果显示**：React Webview，复用上游结果协议，不复制上游 Grid 源码。首版用有行数上限的预览表；虚拟滚动、续页和列交互留给后续。
- **存储**：密码用 VS Code SecretStorage，运行时只进入 sidecar 会话，不写数据源文件。数据源配置和 OpenIDEA 自己的查询历史保存在扩展的本机存储目录，不进入项目。不要把机密写在 SQL 文本中。
- **隔离**：只打开扩展自己的数据目录作为 OpenIDEA 项目，不授信或索引你的 VS Code 项目。受限工作区禁用；可执行文件和 TNS 路径仅能由机器设置指定。不提供 DML/DDL 或表格编辑；后端只读限制不代替数据库账号权限。

后续如果完整后端的性能或体积需要优化，再在 fork 中做 Database-only Sidecar，保持插件协议层可独立测试。首版不引入 N-API、WASM 或新的 Rust 桥接层。

## 验证

```sh
npm test
OPENIDEA_SERVER_BINARY=/absolute/path/to/openidea-server npm test
OPENIDEA_SERVER_BINARY=/absolute/path/to/openidea-server npm run test:host
```

第一条测试缺失后端时的报错；第二条用真实 OpenIDEA 测试 SQLite 的连接、字段、只读限制、精度、NULL 和结果行数上限；第三条在临时 VS Code 配置下验证扩展激活、原生树和结果 Webview。可以用 `VSCODE_EXECUTABLE` 指定本机已有的 VS Code 可执行文件，避免下载。

OpenIDEA 是独立的 Apache-2.0 上游项目。此扩展通过公开的上游协议调用单独安装的程序，与 OpenIDEA 官方无隶属关系。
