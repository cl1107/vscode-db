namespace VsCodeDb.Server.Providers;

using System.Data.Common;
using MySqlConnector;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Sql;

public sealed class MySqlProvider : DbProviderBase, IDiagramProvider
{
    // Initialize connector settings while loading profiles. No sockets are opened.
    private static readonly Lazy<bool> Initialized = new(() =>
    {
        using var connection = new MySqlConnection(new MySqlConnectionStringBuilder { Pooling = false }.ConnectionString);
        return true;
    });

    public static void PrepareDriver() => _ = Initialized.Value;

    public override string Driver => "mysql";
    public override bool SupportsEnforcedReadOnly => true;

    public override async Task<DbConnection> OpenConnectionAsync(ConnectionContext ctx, CancellationToken ct)
    {
        var src = ctx.Source;
        var builder = new MySqlConnectionStringBuilder
        {
            Server = ctx.Host,
            Port = (uint)(ctx.Port > 0 ? ctx.Port : 3306),
            Database = string.IsNullOrWhiteSpace(ctx.DatabaseOverride) ? (src.Database ?? "") : ctx.DatabaseOverride,
            UserID = src.User ?? "",
            Password = ctx.Password ?? "",
            SslMode = src.Ssl == "verifyFull" ? MySqlSslMode.VerifyFull : MySqlSslMode.Preferred,
            Pooling = false,
            ConnectionTimeout = 15,
            DefaultCommandTimeout = 120,
            TreatTinyAsBoolean = false,
            AllowUserVariables = true
        };

        var conn = new MySqlConnection(builder.ToString());
        await conn.OpenAsync(ct).ConfigureAwait(false);

        if (ctx.ReadOnlyConnection)
        {
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SET SESSION TRANSACTION READ ONLY;";
            await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        return conn;
    }

    public override async Task<string> GetVersionAsync(DbConnection conn, CancellationToken ct)
    {
        var v = await QueryScalarStringAsync(conn, "SELECT VERSION();", ct).ConfigureAwait(false);
        return $"MySQL {v ?? "unknown"}";
    }

    public override async Task<DatabasesResult> GetDatabasesAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        var current = await QueryScalarStringAsync(conn, "SELECT DATABASE();", ct).ConfigureAwait(false) ?? source.Database ?? "";
        var schemas = await GetSchemasAsync(conn, ct).ConfigureAwait(false);
        return new DatabasesResult { Current = current, Names = schemas };
    }

    public override async Task<List<string>> GetSchemasAsync(DbConnection conn, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME;", ct).ConfigureAwait(false);
        return rows.Select(r => r.GetValueOrDefault("SCHEMA_NAME") ?? "").Where(n => !string.IsNullOrEmpty(n)).ToList();
    }

    public override async Task<List<TableSummary>> GetTablesAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT TABLE_NAME AS name,
                   CASE TABLE_TYPE WHEN 'VIEW' THEN 'view' ELSE 'table' END AS kind
            FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = @schema
            ORDER BY TABLE_NAME;
            """, ct, ("@schema", schema)).ConfigureAwait(false);

        return rows.Select(r => new TableSummary
        {
            Name = r.GetValueOrDefault("name") ?? "",
            Kind = r.GetValueOrDefault("kind") ?? "table"
        }).ToList();
    }

    public override Task<TableDetails> GetTableDetailsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
        => ReadDetailsAsync(conn, null, schema, table, ct);

    protected override async Task<TableDetails> ReadDetailsAsync(DbConnection conn, DbTransaction? tx, string schema, string table, CancellationToken ct)
    {
        var sets = await QueryMultiResultRowsAsync(conn, tx,
            """
            SELECT TABLE_COMMENT, ENGINE, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table;
            SELECT COLUMN_NAME AS name, COLUMN_TYPE AS data_type, IS_NULLABLE AS nullable,
                   COLUMN_DEFAULT AS col_default, EXTRA AS extra, COLUMN_COMMENT AS col_comment
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table
            ORDER BY ORDINAL_POSITION;
            SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col_name, SEQ_IN_INDEX AS seq,
                   CASE WHEN SUB_PART IS NULL THEN 0 ELSE 1 END AS has_prefix
            FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table
            ORDER BY INDEX_NAME, SEQ_IN_INDEX;
            SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS col_name,
                   REFERENCED_TABLE_SCHEMA AS ref_schema, REFERENCED_TABLE_NAME AS ref_table,
                   REFERENCED_COLUMN_NAME AS ref_col, ORDINAL_POSITION AS pos
            FROM information_schema.KEY_COLUMN_USAGE
            WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table AND REFERENCED_TABLE_NAME IS NOT NULL
            ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION;
            SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS events
            FROM information_schema.TRIGGERS
            WHERE EVENT_OBJECT_SCHEMA = @schema AND EVENT_OBJECT_TABLE = @table
            ORDER BY TRIGGER_NAME;
            """, ct, ("@schema", schema), ("@table", table)).ConfigureAwait(false);

        var tblRows = sets.Count > 0 ? sets[0] : [];
        var colRows = sets.Count > 1 ? sets[1] : [];
        var idxRows = sets.Count > 2 ? sets[2] : [];
        var fkRows = sets.Count > 3 ? sets[3] : [];
        var trigRows = sets.Count > 4 ? sets[4] : [];

        return BuildDetails(schema, table, tblRows, colRows, idxRows, fkRows, trigRows);
    }

    public async Task<List<TableDetails>> GetDiagramAsync(DbConnection conn, string schema, List<string> tables, CancellationToken ct)
    {
        var names = string.Join(", ", tables.Select((_, i) => $"@t{i}"));
        var parameters = new (string, object?)[tables.Count + 1];
        parameters[0] = ("@schema", schema);
        for (var i = 0; i < tables.Count; i++) parameters[i + 1] = ($"@t{i}", tables[i]);

        var sets = await QueryMultiResultRowsAsync(conn, null,
            $"""
            SELECT TABLE_NAME, COLUMN_NAME AS name, COLUMN_TYPE AS data_type, IS_NULLABLE AS nullable
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = @schema AND TABLE_NAME IN ({names})
            ORDER BY TABLE_NAME, ORDINAL_POSITION;
            SELECT TABLE_NAME, INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col_name,
                   CASE WHEN SUB_PART IS NULL THEN 0 ELSE 1 END AS has_prefix
            FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = @schema AND TABLE_NAME IN ({names})
            ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX;
            SELECT TABLE_NAME, CONSTRAINT_NAME AS name, COLUMN_NAME AS col_name,
                   REFERENCED_TABLE_SCHEMA AS ref_schema, REFERENCED_TABLE_NAME AS ref_table,
                   REFERENCED_COLUMN_NAME AS ref_col
            FROM information_schema.KEY_COLUMN_USAGE
            WHERE TABLE_SCHEMA = @schema AND TABLE_NAME IN ({names}) AND REFERENCED_TABLE_NAME IS NOT NULL
            ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION;
            """, ct, parameters).ConfigureAwait(false);

        static string TableName(Dictionary<string, string?> row) => row["TABLE_NAME"]!;
        var columns = sets[0].ToLookup(TableName);
        var indexes = sets[1].ToLookup(TableName);
        var references = sets[2].ToLookup(TableName);
        return tables.Select(table => BuildDetails(schema, table, [], columns[table],
            indexes[table], references[table], [])).ToList();
    }

    private static TableDetails BuildDetails(string schema, string table,
        List<Dictionary<string, string?>> tblRows, IEnumerable<Dictionary<string, string?>> colRows,
        IEnumerable<Dictionary<string, string?>> idxRows, IEnumerable<Dictionary<string, string?>> fkRows,
        IEnumerable<Dictionary<string, string?>> trigRows)
    {
        var comment = tblRows.FirstOrDefault()?.GetValueOrDefault("TABLE_COMMENT");
        if (string.IsNullOrEmpty(comment)) comment = null;

        var columns = colRows.Select(r =>
        {
            var extra = r.GetValueOrDefault("extra") ?? "";
            return new DetailColumn
            {
                Name = r.GetValueOrDefault("name") ?? "",
                DataType = r.GetValueOrDefault("data_type") ?? "",
                Nullable = string.Equals(r.GetValueOrDefault("nullable"), "YES", StringComparison.OrdinalIgnoreCase),
                Default = r.GetValueOrDefault("col_default"),
                AutoIncrement = extra.Contains("auto_increment", StringComparison.OrdinalIgnoreCase) ? true : null,
                Generated = extra.Contains(" GENERATED", StringComparison.OrdinalIgnoreCase)
                    || extra.Equals("VIRTUAL", StringComparison.OrdinalIgnoreCase)
                    || extra.Equals("PERSISTENT", StringComparison.OrdinalIgnoreCase)
                    || extra.Equals("STORED", StringComparison.OrdinalIgnoreCase),
                Comment = string.IsNullOrEmpty(r.GetValueOrDefault("col_comment")) ? null : r["col_comment"]
            };
        }).ToList();

        var indexes = idxRows
            .GroupBy(r => r.GetValueOrDefault("name") ?? "")
            .Select(g =>
            {
                var name = g.Key;
                var unique = g.First().GetValueOrDefault("non_unique") == "0";
                return new DetailIndex
                {
                    Name = name,
                    Unique = unique,
                    Incomplete = g.Any(r => r.GetValueOrDefault("has_prefix") == "1" || string.IsNullOrEmpty(r.GetValueOrDefault("col_name"))),
                    Columns = g.Select(r => r.GetValueOrDefault("col_name") ?? "").ToList(),
                    Key = name == "PRIMARY" ? "primary" : unique ? "unique" : null
                };
            }).ToList();

        var foreignKeys = fkRows
            .GroupBy(r => r.GetValueOrDefault("name") ?? "")
            .Select(g => new ForeignKeyMeta
            {
                Schema = schema,
                Table = table,
                Columns = g.Select(r => r.GetValueOrDefault("col_name") ?? "").ToList(),
                RefSchema = g.First().GetValueOrDefault("ref_schema") ?? "",
                RefTable = g.First().GetValueOrDefault("ref_table") ?? "",
                RefColumns = g.Select(r => r.GetValueOrDefault("ref_col") ?? "").ToList()
            }).ToList();

        var triggers = trigRows.Select(r => new TriggerMeta
        {
            Name = r.GetValueOrDefault("name") ?? "",
            Timing = r.GetValueOrDefault("timing") ?? "",
            Events = r.GetValueOrDefault("events") ?? ""
        }).ToList();

        // COLUMN_KEY can report PRI for a NOT NULL unique index even without a PRIMARY constraint.
        var primary = indexes.FirstOrDefault(i => i.Key == "primary");
        var engine = tblRows.Count == 1 && tblRows[0].GetValueOrDefault("TABLE_TYPE") == "BASE TABLE"
            ? tblRows[0].GetValueOrDefault("ENGINE") : null;
        return new TableDetails
        {
            Engine = engine,
            Comment = comment,
            Columns = columns.Select(c => c with { PrimaryKey = primary?.Columns.Contains(c.Name) == true }).ToList(),
            Indexes = indexes,
            ForeignKeys = foreignKeys,
            Triggers = triggers
        };
    }

    public override async Task<List<GrantMeta>> GetTableGrantsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT GRANTEE, PRIVILEGE_TYPE, IS_GRANTABLE
            FROM information_schema.TABLE_PRIVILEGES
            WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = @table
            ORDER BY GRANTEE, PRIVILEGE_TYPE;
            """, ct, ("@schema", schema), ("@table", table)).ConfigureAwait(false);

        return rows.Select(r => new GrantMeta
        {
            Grantee = r.GetValueOrDefault("GRANTEE") ?? "",
            Grantor = null,
            Privilege = r.GetValueOrDefault("PRIVILEGE_TYPE") ?? "",
            Grantable = string.Equals(r.GetValueOrDefault("IS_GRANTABLE"), "YES", StringComparison.OrdinalIgnoreCase)
        }).ToList();
    }

    public override async Task<SchemaObjects> GetSchemaObjectsAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT ROUTINE_NAME AS name, LOWER(ROUTINE_TYPE) AS kind, DTD_IDENTIFIER AS returns
            FROM information_schema.ROUTINES
            WHERE ROUTINE_SCHEMA = @schema
            ORDER BY ROUTINE_NAME;
            """, ct, ("@schema", schema)).ConfigureAwait(false);

        return new SchemaObjects
        {
            Routines = rows.Select(r => new RoutineMeta
            {
                Name = r.GetValueOrDefault("name") ?? "",
                Kind = r.GetValueOrDefault("kind") ?? "function",
                Arguments = "",
                Returns = r.GetValueOrDefault("returns") ?? ""
            }).ToList()
        };
    }

    public override async Task<string> GetTableDdlAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            $"SHOW CREATE TABLE {SqlDialect.QualifyTable(schema, table, Driver)};", ct).ConfigureAwait(false);
        var row = rows.FirstOrDefault();
        if (row is not null)
        {
            var ddl = row.GetValueOrDefault("Create Table") ?? row.GetValueOrDefault("Create View");
            if (!string.IsNullOrWhiteSpace(ddl)) return ddl + ";";
        }
        throw new StructuredError("DDL_UNAVAILABLE", $"DDL not available for '{schema}.{table}'.");
    }

    public override async Task<string> GetObjectDdlAsync(DbConnection conn, string schema, string kind, string name, CancellationToken ct)
    {
        var sql = kind switch
        {
            "procedure" => $"SHOW CREATE PROCEDURE {SqlDialect.QualifyTable(schema, name, Driver)};",
            "function" => $"SHOW CREATE FUNCTION {SqlDialect.QualifyTable(schema, name, Driver)};",
            "trigger" => $"SHOW CREATE TRIGGER {SqlDialect.QualifyTable(schema, name, Driver)};",
            _ => throw new StructuredError("DDL_UNAVAILABLE", $"Unsupported MySQL object kind '{kind}'.")
        };

        var rows = await QueryRowsAsync(conn, sql, ct).ConfigureAwait(false);
        var row = rows.FirstOrDefault();
        if (row is not null)
        {
            var ddl = row.GetValueOrDefault("Create Procedure")
                ?? row.GetValueOrDefault("Create Function")
                ?? row.GetValueOrDefault("SQL Original Statement");
            if (!string.IsNullOrWhiteSpace(ddl)) return ddl + ";";
        }
        throw new StructuredError("DDL_UNAVAILABLE", $"DDL not available for {kind} '{schema}.{name}'.");
    }

    public override async Task<CompletionModel> GetCompletionModelAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        const int maxColumns = DefaultMaxCompletionColumns;
        const int maxFkRows = DefaultMaxCompletionFkRows;
        var fallbackSchema = source.Database ?? "";

        var sets = await QueryMultiResultRowsAsync(conn, null,
            $"""
            SELECT DATABASE() AS db_name;
            SELECT c.TABLE_SCHEMA, c.TABLE_NAME,
                   CASE t.TABLE_TYPE WHEN 'VIEW' THEN 'view' ELSE 'table' END AS TABLE_KIND,
                   c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_KEY, c.COLUMN_DEFAULT
            FROM information_schema.COLUMNS c
            JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
            WHERE c.TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
            ORDER BY CASE WHEN c.TABLE_SCHEMA = COALESCE(DATABASE(), @defSchema) THEN 0 ELSE 1 END,
                     c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION
            LIMIT {maxColumns + 1};
            SELECT TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME,
                   REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
            FROM information_schema.KEY_COLUMN_USAGE
            WHERE REFERENCED_TABLE_NAME IS NOT NULL
              AND TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
            ORDER BY CASE WHEN TABLE_SCHEMA = COALESCE(DATABASE(), @defSchema) THEN 0 ELSE 1 END,
                     TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION
            LIMIT {maxFkRows + 1};
            """, ct, ("@defSchema", fallbackSchema)).ConfigureAwait(false);

        var defaultSchema = sets.Count > 0 ? sets[0].FirstOrDefault()?.GetValueOrDefault("db_name") ?? fallbackSchema : fallbackSchema;
        var colRows = sets.Count > 1 ? sets[1] : [];
        var fkRows = sets.Count > 2 ? sets[2] : [];

        bool truncated = TrimOverflowColumns(colRows, maxColumns, r => (r.GetValueOrDefault("TABLE_SCHEMA") ?? "", r.GetValueOrDefault("TABLE_NAME") ?? ""));

        var tables = colRows
            .GroupBy(r => (Schema: r.GetValueOrDefault("TABLE_SCHEMA") ?? "", Name: r.GetValueOrDefault("TABLE_NAME") ?? "", Kind: r.GetValueOrDefault("TABLE_KIND") ?? "table"))
            .Select(g => new CompletionTable
            {
                Schema = g.Key.Schema,
                Name = g.Key.Name,
                Kind = g.Key.Kind,
                Columns = g.Select(r => new CompletionColumn
                {
                    Name = r.GetValueOrDefault("COLUMN_NAME") ?? "",
                    DataType = r.GetValueOrDefault("COLUMN_TYPE") ?? "",
                    Nullable = string.Equals(r.GetValueOrDefault("IS_NULLABLE"), "YES", StringComparison.OrdinalIgnoreCase),
                    PrimaryKey = string.Equals(r.GetValueOrDefault("COLUMN_KEY"), "PRI", StringComparison.OrdinalIgnoreCase),
                    HasDefault = r.GetValueOrDefault("COLUMN_DEFAULT") is not null
                }).ToList()
            }).ToList();

        if (TrimOverflowForeignKeys(fkRows, maxFkRows, r => (r.GetValueOrDefault("TABLE_SCHEMA") ?? "", r.GetValueOrDefault("TABLE_NAME") ?? "", r.GetValueOrDefault("CONSTRAINT_NAME") ?? "")))
        {
            truncated = true;
        }

        var foreignKeys = fkRows
            .GroupBy(r => (Schema: r.GetValueOrDefault("TABLE_SCHEMA") ?? "", Table: r.GetValueOrDefault("TABLE_NAME") ?? "", Name: r.GetValueOrDefault("CONSTRAINT_NAME") ?? ""))
            .Select(g => new ForeignKeyMeta
            {
                Schema = g.Key.Schema,
                Table = g.Key.Table,
                Columns = g.Select(r => r.GetValueOrDefault("COLUMN_NAME") ?? "").ToList(),
                RefSchema = g.First().GetValueOrDefault("REFERENCED_TABLE_SCHEMA") ?? "",
                RefTable = g.First().GetValueOrDefault("REFERENCED_TABLE_NAME") ?? "",
                RefColumns = g.Select(r => r.GetValueOrDefault("REFERENCED_COLUMN_NAME") ?? "").ToList()
            }).ToList();

        return new CompletionModel
        {
            DefaultSchema = defaultSchema,
            Tables = tables,
            ForeignKeys = foreignKeys,
            Truncated = truncated ? true : null
        };
    }

    public override async Task SetActiveSchemaAsync(DbConnection conn, DbTransaction? tx, string schema, CancellationToken ct)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"USE {SqlDialect.QuoteIdent(schema, Driver)};";
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public override async Task<DbTransaction?> BeginReadOnlyTransactionAsync(DbConnection conn, CancellationToken ct)
    {
        using (var setRo = conn.CreateCommand())
        {
            setRo.CommandText = "SET TRANSACTION READ ONLY;";
            await setRo.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }
        return await conn.BeginTransactionAsync(ct).ConfigureAwait(false);
    }

    public override async Task<List<PlanNode>> ExplainAsync(DbConnection conn, DbTransaction? tx, string statement, string? schema, CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(schema))
        {
            await SetActiveSchemaAsync(conn, tx, schema, ct).ConfigureAwait(false);
        }
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "EXPLAIN FORMAT=JSON " + statement;
        cmd.CommandTimeout = 60;
        var json = (await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false))?.ToString() ?? "{}";
        return ExplainParser.ParseMySqlJson(json);
    }
}
