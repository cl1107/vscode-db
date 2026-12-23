namespace VsCodeDb.Server.Providers;

using System.Data.Common;
using Microsoft.Data.SqlClient;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Sql;

public sealed class SqlServerProvider : DbProviderBase
{
    public override string Driver => "sqlServer";

    public override async Task<DbConnection> OpenConnectionAsync(ConnectionContext ctx, CancellationToken ct)
    {
        var src = ctx.Source;
        var dataSource = ctx.Port > 0 && ctx.Port != 1433 ? $"{ctx.Host},{ctx.Port}" : ctx.Host;
        var builder = new SqlConnectionStringBuilder
        {
            DataSource = dataSource,
            InitialCatalog = string.IsNullOrWhiteSpace(ctx.DatabaseOverride) ? (src.Database ?? "master") : ctx.DatabaseOverride,
            UserID = src.User ?? "",
            Password = ctx.Password ?? "",
            Encrypt = true,
            TrustServerCertificate = src.Ssl != "verifyFull",
            Pooling = false,
            ConnectTimeout = 15,
            ApplicationIntent = ctx.ReadOnlyConnection ? ApplicationIntent.ReadOnly : ApplicationIntent.ReadWrite
        };

        var conn = new SqlConnection(builder.ToString());
        await conn.OpenAsync(ct).ConfigureAwait(false);
        return conn;
    }

    public override async Task<string> GetVersionAsync(DbConnection conn, CancellationToken ct)
    {
        return await QueryScalarStringAsync(conn, "SELECT @@VERSION;", ct).ConfigureAwait(false) ?? "SQL Server";
    }

    public override async Task<DatabasesResult> GetDatabasesAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        var current = await QueryScalarStringAsync(conn, "SELECT DB_NAME();", ct).ConfigureAwait(false) ?? source.Database ?? "";
        var rows = await QueryRowsAsync(conn, "SELECT name FROM sys.databases ORDER BY name;", ct).ConfigureAwait(false);
        return new DatabasesResult
        {
            Current = current,
            Names = rows.Select(r => r.GetValueOrDefault("name") ?? "").Where(n => !string.IsNullOrEmpty(n)).ToList()
        };
    }

    public override async Task<List<string>> GetSchemasAsync(DbConnection conn, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT name FROM sys.schemas
            WHERE principal_id < 16384 AND name NOT IN ('guest', 'INFORMATION_SCHEMA', 'sys')
            ORDER BY CASE WHEN name = 'dbo' THEN 0 ELSE 1 END, name;
            """, ct).ConfigureAwait(false);
        return rows.Select(r => r.GetValueOrDefault("name") ?? "").Where(n => !string.IsNullOrEmpty(n)).ToList();
    }

    public override async Task<List<TableSummary>> GetTablesAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT TABLE_NAME AS name,
                   CASE TABLE_TYPE WHEN 'VIEW' THEN 'view' ELSE 'table' END AS kind
            FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_SCHEMA = @schema
            ORDER BY TABLE_NAME;
            """, ct, ("@schema", schema)).ConfigureAwait(false);

        return rows.Select(r => new TableSummary
        {
            Name = r.GetValueOrDefault("name") ?? "",
            Kind = r.GetValueOrDefault("kind") ?? "table"
        }).ToList();
    }

    public override async Task<TableDetails> GetTableDetailsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var sets = await QueryMultiResultRowsAsync(conn, null,
            """
            SELECT c.name AS name,
                   TYPE_NAME(c.user_type_id) +
                     CASE WHEN TYPE_NAME(c.user_type_id) IN ('varchar','nvarchar','char','nchar','varbinary','binary')
                          THEN '(' + CASE WHEN c.max_length = -1 THEN 'MAX'
                                          WHEN TYPE_NAME(c.user_type_id) IN ('nvarchar','nchar') THEN CAST(c.max_length/2 AS VARCHAR(10))
                                          ELSE CAST(c.max_length AS VARCHAR(10)) END + ')'
                          WHEN TYPE_NAME(c.user_type_id) IN ('decimal','numeric')
                          THEN '(' + CAST(c.precision AS VARCHAR(10)) + ',' + CAST(c.scale AS VARCHAR(10)) + ')'
                          ELSE '' END AS data_type,
                   c.is_nullable AS nullable,
                   dc.definition AS col_default,
                   c.is_identity, c.is_computed, c.system_type_id,
                   cc.definition AS expression_sql, cc.is_persisted,
                   icl.seed_value, icl.increment_value,
                   CASE WHEN pk.column_id IS NOT NULL THEN 1 ELSE 0 END AS primary_key
            FROM sys.columns c
            JOIN sys.objects o ON o.object_id = c.object_id
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
            LEFT JOIN sys.identity_columns icl ON icl.object_id = c.object_id AND icl.column_id = c.column_id
            LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
            LEFT JOIN (
              SELECT ic.object_id, ic.column_id
              FROM sys.indexes i
              JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
              WHERE i.is_primary_key = 1
            ) pk ON pk.object_id = c.object_id AND pk.column_id = c.column_id
            WHERE s.name = @schema AND o.name = @table
            ORDER BY c.column_id;

            SELECT i.name AS name, i.is_unique, i.is_primary_key, i.is_unique_constraint, c.name AS col_name, ic.key_ordinal
            FROM sys.indexes i
            JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0
            JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
            JOIN sys.objects o ON o.object_id = i.object_id
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            WHERE s.name = @schema AND o.name = @table AND i.name IS NOT NULL
            ORDER BY i.is_primary_key DESC, i.name, ic.key_ordinal;

            SELECT fk.name AS name, c1.name AS col_name, s2.name AS ref_schema, o2.name AS ref_table, c2.name AS ref_col, fkc.constraint_column_id
            FROM sys.foreign_keys fk
            JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
            JOIN sys.objects o1 ON o1.object_id = fk.parent_object_id
            JOIN sys.schemas s1 ON s1.schema_id = o1.schema_id
            JOIN sys.columns c1 ON c1.object_id = o1.object_id AND c1.column_id = fkc.parent_column_id
            JOIN sys.objects o2 ON o2.object_id = fk.referenced_object_id
            JOIN sys.schemas s2 ON s2.schema_id = o2.schema_id
            JOIN sys.columns c2 ON c2.object_id = o2.object_id AND c2.column_id = fkc.referenced_column_id
            WHERE s1.name = @schema AND o1.name = @table
            ORDER BY fk.name, fkc.constraint_column_id;

            SELECT tr.name AS name,
                   CASE WHEN tr.is_instead_of_trigger = 1 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
                   te.type_desc AS event_desc
            FROM sys.triggers tr
            JOIN sys.objects o ON o.object_id = tr.parent_id
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            LEFT JOIN sys.trigger_events te ON te.object_id = tr.object_id
            WHERE s.name = @schema AND o.name = @table
            ORDER BY tr.name, te.type_desc;
            """, ct, ("@schema", schema), ("@table", table)).ConfigureAwait(false);

        var colRows = sets.Count > 0 ? sets[0] : [];
        var idxRows = sets.Count > 1 ? sets[1] : [];
        var fkRows = sets.Count > 2 ? sets[2] : [];
        var trigRows = sets.Count > 3 ? sets[3] : [];

        var columns = colRows.Select(r => new DetailColumn
        {
            Name = r.GetValueOrDefault("name") ?? "",
            DataType = r.GetValueOrDefault("data_type") ?? "",
            Nullable = r.GetValueOrDefault("nullable") is "true" or "1",
            Generated = r["is_identity"] is "1" or "true" || r["is_computed"] is "1" or "true" || r["system_type_id"] == "189",
            GenerationSql = r["is_identity"] is "1" or "true"
                ? $"IDENTITY({r["seed_value"]},{r["increment_value"]})"
                : r["expression_sql"] is string expression
                    ? $"AS {expression}" + (r["is_persisted"] is "1" or "true" ? " PERSISTED" : "")
                    : null,
            Default = r.GetValueOrDefault("col_default"),
            PrimaryKey = r.GetValueOrDefault("primary_key") is "1" or "true",
            Comment = null
        }).ToList();

        var indexes = idxRows
            .GroupBy(r => r.GetValueOrDefault("name") ?? "")
            .Select(g =>
            {
                var first = g.First();
                var isPk = first.GetValueOrDefault("is_primary_key") is "true" or "1";
                var isUnique = first.GetValueOrDefault("is_unique") is "true" or "1";
                var isUqCon = first.GetValueOrDefault("is_unique_constraint") is "true" or "1";
                return new DetailIndex
                {
                    Name = g.Key,
                    Unique = isUnique,
                    Columns = g.Select(r => r.GetValueOrDefault("col_name") ?? "").ToList(),
                    Key = isPk ? "primary" : isUqCon ? "unique" : null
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

        var triggers = trigRows
            .GroupBy(r => (Name: r.GetValueOrDefault("name") ?? "", Timing: r.GetValueOrDefault("timing") ?? ""))
            .Select(g => new TriggerMeta
            {
                Name = g.Key.Name,
                Timing = g.Key.Timing,
                Events = string.Join(", ", g.Select(r => r.GetValueOrDefault("event_desc")).Where(e => !string.IsNullOrWhiteSpace(e)).Distinct())
            }).ToList();

        return new TableDetails
        {
            Comment = null,
            Columns = columns,
            Indexes = indexes,
            ForeignKeys = foreignKeys,
            Triggers = triggers
        };
    }

    public override async Task<List<GrantMeta>> GetTableGrantsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT dp.name AS grantee, gp.name AS grantor, perm.permission_name AS privilege,
                   CASE WHEN perm.state = 'W' THEN 1 ELSE 0 END AS grantable
            FROM sys.database_permissions perm
            JOIN sys.objects o ON o.object_id = perm.major_id
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            JOIN sys.database_principals dp ON dp.principal_id = perm.grantee_principal_id
            LEFT JOIN sys.database_principals gp ON gp.principal_id = perm.grantor_principal_id
            WHERE perm.class = 1 AND s.name = @schema AND o.name = @table AND perm.state IN ('G', 'W')
            ORDER BY dp.name, perm.permission_name;
            """, ct, ("@schema", schema), ("@table", table)).ConfigureAwait(false);

        return rows.Select(r => new GrantMeta
        {
            Grantee = r.GetValueOrDefault("grantee") ?? "",
            Grantor = r.GetValueOrDefault("grantor"),
            Privilege = r.GetValueOrDefault("privilege") ?? "",
            Grantable = r.GetValueOrDefault("grantable") is "1" or "true"
        }).ToList();
    }

    public override async Task<CompletionModel> GetCompletionModelAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        const int maxColumns = DefaultMaxCompletionColumns;
        const int maxFkRows = DefaultMaxCompletionFkRows;
        var defaultSchema = await QueryScalarStringAsync(conn, "SELECT SCHEMA_NAME();", ct).ConfigureAwait(false) ?? "dbo";

        var colRows = await QueryRowsAsync(conn,
            $"""
            SELECT TOP ({maxColumns + 1})
                   s.name AS schema_name, o.name AS table_name,
                   CASE o.type WHEN 'V' THEN 'view' ELSE 'table' END AS table_kind,
                   c.name AS col_name, TYPE_NAME(c.user_type_id) AS data_type,
                   c.is_nullable AS nullable,
                   CASE WHEN c.default_object_id <> 0 THEN 1 ELSE 0 END AS has_default,
                   CASE WHEN pk.column_id IS NOT NULL THEN 1 ELSE 0 END AS primary_key
            FROM sys.columns c
            JOIN sys.objects o ON o.object_id = c.object_id AND o.type IN ('U', 'V')
            JOIN sys.schemas s ON s.schema_id = o.schema_id AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA')
            LEFT JOIN (
              SELECT ic.object_id, ic.column_id
              FROM sys.indexes i
              JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
              WHERE i.is_primary_key = 1
            ) pk ON pk.object_id = c.object_id AND pk.column_id = c.column_id
            ORDER BY CASE WHEN s.name = @defSchema THEN 0 WHEN s.name = 'dbo' THEN 1 ELSE 2 END,
                     s.name, o.name, c.column_id;
            """, ct, ("@defSchema", defaultSchema)).ConfigureAwait(false);

        bool truncated = TrimOverflowColumns(colRows, maxColumns, r => (r.GetValueOrDefault("schema_name") ?? "", r.GetValueOrDefault("table_name") ?? ""));

        var tables = colRows
            .GroupBy(r => (Schema: r.GetValueOrDefault("schema_name") ?? "", Name: r.GetValueOrDefault("table_name") ?? "", Kind: r.GetValueOrDefault("table_kind") ?? "table"))
            .Select(g => new CompletionTable
            {
                Schema = g.Key.Schema,
                Name = g.Key.Name,
                Kind = g.Key.Kind,
                Columns = g.Select(r => new CompletionColumn
                {
                    Name = r.GetValueOrDefault("col_name") ?? "",
                    DataType = r.GetValueOrDefault("data_type") ?? "",
                    Nullable = r.GetValueOrDefault("nullable") is "true" or "1",
                    PrimaryKey = r.GetValueOrDefault("primary_key") is "true" or "1",
                    HasDefault = r.GetValueOrDefault("has_default") is "true" or "1"
                }).ToList()
            }).ToList();

        var fkRows = await QueryRowsAsync(conn,
            $"""
            SELECT TOP ({maxFkRows + 1})
                   s1.name AS schema_name, o1.name AS table_name, fk.name AS fk_name,
                   c1.name AS col_name, s2.name AS ref_schema, o2.name AS ref_table, c2.name AS ref_col
            FROM sys.foreign_keys fk
            JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
            JOIN sys.objects o1 ON o1.object_id = fk.parent_object_id
            JOIN sys.schemas s1 ON s1.schema_id = o1.schema_id
            JOIN sys.columns c1 ON c1.object_id = o1.object_id AND c1.column_id = fkc.parent_column_id
            JOIN sys.objects o2 ON o2.object_id = fk.referenced_object_id
            JOIN sys.schemas s2 ON s2.schema_id = o2.schema_id
            JOIN sys.columns c2 ON c2.object_id = o2.object_id AND c2.column_id = fkc.referenced_column_id
            ORDER BY CASE WHEN s1.name = @defSchema THEN 0 WHEN s1.name = 'dbo' THEN 1 ELSE 2 END,
                     s1.name, o1.name, fk.name, fkc.constraint_column_id;
            """, ct, ("@defSchema", defaultSchema)).ConfigureAwait(false);

        if (TrimOverflowForeignKeys(fkRows, maxFkRows, r => (r.GetValueOrDefault("schema_name") ?? "", r.GetValueOrDefault("table_name") ?? "", r.GetValueOrDefault("fk_name") ?? "")))
        {
            truncated = true;
        }

        var foreignKeys = fkRows
            .GroupBy(r => (Schema: r.GetValueOrDefault("schema_name") ?? "", Table: r.GetValueOrDefault("table_name") ?? "", Name: r.GetValueOrDefault("fk_name") ?? ""))
            .Select(g => new ForeignKeyMeta
            {
                Schema = g.Key.Schema,
                Table = g.Key.Table,
                Columns = g.Select(r => r.GetValueOrDefault("col_name") ?? "").ToList(),
                RefSchema = g.First().GetValueOrDefault("ref_schema") ?? "",
                RefTable = g.First().GetValueOrDefault("ref_table") ?? "",
                RefColumns = g.Select(r => r.GetValueOrDefault("ref_col") ?? "").ToList()
            }).ToList();

        return new CompletionModel
        {
            DefaultSchema = defaultSchema,
            Tables = tables,
            ForeignKeys = foreignKeys,
            Truncated = truncated ? true : null
        };
    }

    public override async Task<SchemaObjects> GetSchemaObjectsAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var routineRows = await QueryRowsAsync(conn,
            """
            SELECT ROUTINE_NAME AS name, LOWER(ROUTINE_TYPE) AS kind, DATA_TYPE AS returns
            FROM INFORMATION_SCHEMA.ROUTINES
            WHERE ROUTINE_SCHEMA = @schema
            ORDER BY ROUTINE_NAME;
            """, ct, ("@schema", schema)).ConfigureAwait(false);

        var seqRows = await QueryRowsAsync(conn,
            """
            SELECT q.name, TYPE_NAME(q.user_type_id) AS data_type
            FROM sys.sequences q
            JOIN sys.schemas s ON s.schema_id = q.schema_id
            WHERE s.name = @schema
            ORDER BY q.name;
            """, ct, ("@schema", schema)).ConfigureAwait(false);

        return new SchemaObjects
        {
            Routines = routineRows.Select(r => new RoutineMeta
            {
                Name = r.GetValueOrDefault("name") ?? "",
                Kind = r.GetValueOrDefault("kind") ?? "function",
                Arguments = "",
                Returns = r.GetValueOrDefault("returns") ?? ""
            }).ToList(),
            Sequences = seqRows.Select(r => new NamedObjectMeta
            {
                Name = r.GetValueOrDefault("name") ?? "",
                DataType = r.GetValueOrDefault("data_type") ?? ""
            }).ToList()
        };
    }

    public override async Task<string> GetTableDdlAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var viewRows = await QueryRowsAsync(conn,
            """
            SELECT OBJECT_DEFINITION(o.object_id) AS def
            FROM sys.objects o
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            WHERE s.name = @schema AND o.name = @table AND o.type = 'V';
            """, ct, ("@schema", schema), ("@table", table)).ConfigureAwait(false);
        if (viewRows.FirstOrDefault()?.GetValueOrDefault("def") is string vdef && !string.IsNullOrWhiteSpace(vdef))
        {
            return vdef.Trim();
        }

        var details = await GetTableDetailsAsync(conn, schema, table, ct).ConfigureAwait(false);
        var lines = details.Columns.Select(c =>
        {
            if (c.GenerationSql?.StartsWith("AS ", StringComparison.Ordinal) == true)
            {
                var persistedNotNull = c.GenerationSql.EndsWith(" PERSISTED", StringComparison.Ordinal) && !c.Nullable ? " NOT NULL" : "";
                return $"  {SqlDialect.QuoteIdent(c.Name, Driver)} {c.GenerationSql}{persistedNotNull}";
            }
            var def = c.GenerationSql != null ? $" {c.GenerationSql}" : c.Default is not null ? $" DEFAULT {c.Default}" : "";
            var nn = c.Nullable ? " NULL" : " NOT NULL";
            return $"  {SqlDialect.QuoteIdent(c.Name, Driver)} {c.DataType}{def}{nn}";
        }).ToList();

        var pk = details.Indexes.FirstOrDefault(i => i.Key == "primary");
        if (pk is not null && pk.Columns.Count > 0)
        {
            lines.Add($"  PRIMARY KEY ({string.Join(", ", pk.Columns.Select(c => SqlDialect.QuoteIdent(c, Driver)))})");
        }

        return $"CREATE TABLE {SqlDialect.QualifyTable(schema, table, Driver)} (\n{string.Join(",\n", lines)}\n);";
    }

    public override async Task<string> GetObjectDdlAsync(DbConnection conn, string schema, string kind, string name, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            "SELECT OBJECT_DEFINITION(OBJECT_ID(@full)) AS def;",
            ct, ("@full", $"{schema}.{name}")).ConfigureAwait(false);
        var def = rows.FirstOrDefault()?.GetValueOrDefault("def");
        if (!string.IsNullOrWhiteSpace(def)) return def;
        throw new StructuredError("DDL_UNAVAILABLE", $"DDL not available for {kind} '{schema}.{name}'.");
    }

    public override async Task<List<PlanNode>> ExplainAsync(DbConnection conn, DbTransaction? tx, string statement, string? schema, CancellationToken ct)
    {
        using (var on = conn.CreateCommand())
        {
            on.Transaction = tx;
            on.CommandText = "SET SHOWPLAN_XML ON;";
            await on.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }
        try
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = statement;
            cmd.CommandTimeout = 60;
            var xml = (await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false))?.ToString() ?? "";
            return ExplainParser.ParseSqlServerXml(xml);
        }
        finally
        {
            using var off = conn.CreateCommand();
            off.Transaction = tx;
            off.CommandText = "SET SHOWPLAN_XML OFF;";
            try { await off.ExecuteNonQueryAsync(CancellationToken.None).ConfigureAwait(false); } catch { }
        }
    }
}
