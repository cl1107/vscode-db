# VS Code DB 架构与路线图

自 **v1.0.0 引擎（protocol 1）** 起，VS Code DB 已全面切换为仓库内自研的 **.NET 11 (`net11.0`) `vscode-db-server`**（位于 `server/`），彻底移除对第三方 OpenIDEA sidecar 的运行时、下载与打包依赖。

## 当前已交付状态

| 能力域 | 实现状态 | 验证边界 |
|---|---|---|
| 自研 .NET 11 数据库引擎 | JSON-RPC 2.0 over stdio（零外部 RPC 包）、6 种驱动（SQLite/PostgreSQL/MySQL/SQL Server/Oracle/ClickHouse）、SSH 隧道、按工作区隔离历史、旧版 OpenIDEA 配置/分组/历史只读幂等迁移 | SQLite 真实端到端 + xUnit 全覆盖；其余 5 驱动编译通过、CI 含 MySQL/Oracle 容器验收，其余需实库验收 |
| GUI 交互与结果工作台 | 连接管理、对象树、DDL、SQL 编辑器固定 CodeLens、元数据补全、Explain Plan、ER 图、Schema Compare、表分页编辑、SELECT 乐观锁复合主键编辑、长查询取消 | Node 集成测试 + VS Code 扩展宿主实测（SQLite） |
| AI Agent 隔离会话 | 原生 `db_agent_execute`，独立短连接不共享 GUI 事务；SQLite/PG/MySQL/Oracle/ClickHouse 数据库端强制只读；SQL Server 只读模式 fail-closed 拒绝 | SQLite 真机隔离验证 + SQL Server fail-closed 单元测试 |
| 分平台内置 VSIX 分发 | `npm run package` 清理过期 `bin/`、现编目标平台自包含 `.NET 11` 单文件服务并打入分平台 VSIX（输出至 `artifacts/`）；保留 `vscode-db.serverPath` 自定义覆盖 | 已验证 macOS arm64 打包与宿主内置发现；Linux/Windows 需对应平台实机验收 |

## 后续演进方向

- 在真实容器/测试环境持续补齐 PostgreSQL、SQL Server、ClickHouse 与 SSH 堡垒机端到端回归测试。
- 评估结果游标流式续页与多平台 CI release 流水线自动构建分平台 VSIX。
