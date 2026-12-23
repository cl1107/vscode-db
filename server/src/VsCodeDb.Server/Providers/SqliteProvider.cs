namespace VsCodeDb.Server.Providers;

using System.Data.Common;
using Microsoft.Data.Sqlite;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Sql;

public sealed class SqliteProvider : DbProviderBase, IDiagramProvider
{
    public override string Driver => "sqlite";
    public override bool SupportsEnforcedReadOnly => true;

    public override async Task<DbConnection> OpenConnectionAsync(ConnectionContext ctx, CancellationToken ct)
    {
        var file = ctx.Source.File?.Trim();
        if (string.IsNullOrEmpty(file))
        {
            throw new StructuredError("INVALID_CONFIG", "SQLite database file path is required.");
        }

        var builder = new SqliteConnectionStringBuilder
        {
            DataSource = file,
            Mode = ctx.ReadOnlyConnection ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWrite,
            Pooling = false
        };

        var conn = new SqliteConnection(builder.ToString());
        await conn.OpenAsync(ct).ConfigureAwait(false);

        if (ctx.ReadOnlyConnection)
        {
            using var pragma = conn.CreateCommand();
            pragma.CommandText = "PRAGMA query_only = ON;";
            await pragma.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }
        else
        {
            using var pragma = conn.CreateCommand();
            pragma.CommandText = "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;";
            await pragma.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        return conn;
    }

    protected override void CancelCommand(DbConnection conn, DbCommand cmd)
    {
        if (conn is SqliteConnection sqliteConn && sqliteConn.Handle is not null)
        {
            try { SQLitePCL.raw.sqlite3_interrupt(sqliteConn.Handle); } catch { }
        }
        base.CancelCommand(conn, cmd);
    }

    public override async Task<string> GetVersionAsync(DbConnection conn, CancellationToken ct)
    {
        var ver = await QueryScalarStringAsync(conn, "SELECT sqlite_version();", ct).ConfigureAwait(false);
        return $"SQLite {ver ?? "unknown"}";
    }

    public override async Task<List<string>> GetSchemasAsync(DbConnection conn, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn, "PRAGMA database_list;", ct).ConfigureAwait(false);
        return rows
            .Select(r => r.GetValueOrDefault("name") ?? "")
            .Where(n => !string.IsNullOrEmpty(n))
            .ToList();
    }

    public override async Task<List<TableSummary>> GetTablesAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var master = $"{SqlDialect.QuoteIdent(schema, Driver)}.sqlite_master";
        var rows = await QueryRowsAsync(conn,
            $"SELECT name, type FROM {master} WHERE type IN ('table', 'view') AND name NOT GLOB 'sqlite_*' ORDER BY name;",
            ct).ConfigureAwait(false);

        return rows.Select(r => new TableSummary
        {
            Name = r.GetValueOrDefault("name") ?? "",
            Kind = r.GetValueOrDefault("type") ?? "table"
        }).ToList();
    }

    public override Task<TableDetails> GetTableDetailsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
        => ReadDetailsAsync(conn, null, schema, table, ct);

    public async Task<List<TableDetails>> GetDiagramAsync(DbConnection conn, string schema, List<string> tables, CancellationToken ct)
    {
        var details = new List<TableDetails>(tables.Count);
        foreach (var table in tables)
            details.Add(await ReadMetadataAsync(conn, null, schema, table, true, ct).ConfigureAwait(false));
        return details;
    }

    protected override Task<TableDetails> ReadDetailsAsync(DbConnection conn, DbTransaction? tx, string schema, string table, CancellationToken ct)
        => ReadMetadataAsync(conn, tx, schema, table, false, ct);

    private async Task<TableDetails> ReadMetadataAsync(DbConnection conn, DbTransaction? tx, string schema, string table, bool diagram, CancellationToken ct)
    {
        var quotedSchema = SqlDialect.QuoteIdent(schema, Driver);
        var quotedTable = SqlDialect.QuoteIdent(table, Driver);

        var colRows = await QueryRowsAsync(conn, tx, $"PRAGMA {quotedSchema}.table_xinfo({quotedTable});", ct).ConfigureAwait(false);
        var columns = colRows.Where(r => r.GetValueOrDefault("hidden") != "1").Select(r => new DetailColumn
        {
            Name = r.GetValueOrDefault("name") ?? "",
            DataType = string.IsNullOrWhiteSpace(r.GetValueOrDefault("type")) ? "ANY" : r["type"]!,
            Nullable = r.GetValueOrDefault("notnull") != "1" && r.GetValueOrDefault("pk") is null or "0",
            Default = r.GetValueOrDefault("dflt_value"),
            PrimaryKey = int.TryParse(r.GetValueOrDefault("pk"), out var pk) && pk > 0,
            Generated = r.GetValueOrDefault("hidden") is "2" or "3" ? true : null,
            Comment = null
        }).ToList();

        var indexes = new List<DetailIndex>();
        var idxList = await QueryRowsAsync(conn, tx, $"PRAGMA {quotedSchema}.index_list({quotedTable});", ct).ConfigureAwait(false);
        foreach (var idx in idxList)
        {
            var idxName = idx.GetValueOrDefault("name") ?? "";
            if (string.IsNullOrEmpty(idxName)) continue;
            var origin = idx.GetValueOrDefault("origin") ?? "";
            if (origin == "pk") continue;

            var infoRows = await QueryRowsAsync(conn, tx, $"PRAGMA {quotedSchema}.index_info({SqlDialect.QuoteIdent(idxName, Driver)});", ct).ConfigureAwait(false);
            var idxCols = infoRows
                .OrderBy(r => int.TryParse(r.GetValueOrDefault("seqno"), out var seq) ? seq : 0)
                .Select(r => r.GetValueOrDefault("name") ?? "")
                .Where(n => !string.IsNullOrEmpty(n))
                .ToList();

            var unique = idx.GetValueOrDefault("unique") == "1";
            indexes.Add(new DetailIndex
            {
                Name = idxName,
                Unique = unique,
                Incomplete = idx.GetValueOrDefault("partial") == "1" || idxCols.Count != infoRows.Count,
                Columns = idxCols,
                Key = origin == "u" ? "unique" : null
            });
        }

        var fkRows = await QueryRowsAsync(conn, tx, $"PRAGMA {quotedSchema}.foreign_key_list({quotedTable});", ct).ConfigureAwait(false);
        var foreignKeys = new List<ForeignKeyMeta>();
        foreach (var grp in fkRows.GroupBy(r => r.GetValueOrDefault("id") ?? "0"))
        {
            var ordered = grp.OrderBy(r => int.TryParse(r.GetValueOrDefault("seq"), out var seq) ? seq : 0).ToList();
            var refTable = ordered[0].GetValueOrDefault("table") ?? "";
            var fromCols = ordered.Select(r => r.GetValueOrDefault("from") ?? "").ToList();
            var toCols = ordered.Select(r => r.GetValueOrDefault("to") ?? "").ToList();
            if (toCols.Any(string.IsNullOrEmpty) && !string.IsNullOrEmpty(refTable))
            {
                // Implicit PK reference in SQLite
                var refInfo = await QueryRowsAsync(conn, tx, $"PRAGMA {quotedSchema}.table_info({SqlDialect.QuoteIdent(refTable, Driver)});", ct).ConfigureAwait(false);
                toCols = refInfo
                    .Select(r => (Name: r.GetValueOrDefault("name") ?? "", Pk: int.TryParse(r.GetValueOrDefault("pk"), out var pk) ? pk : 0))
                    .Where(x => x.Pk > 0)
                    .OrderBy(x => x.Pk)
                    .Select(x => x.Name)
                    .ToList();
            }
            foreignKeys.Add(new ForeignKeyMeta
            {
                Schema = schema,
                Table = table,
                Columns = fromCols,
                RefSchema = schema,
                RefTable = refTable,
                RefColumns = toCols
            });
        }

        if (diagram) return new TableDetails { Columns = columns, Indexes = indexes, ForeignKeys = foreignKeys };

        var trigRows = await QueryRowsAsync(conn, tx,
            $"SELECT name FROM {quotedSchema}.sqlite_master WHERE type = 'trigger' AND tbl_name = @tbl ORDER BY name;",
            ct, ("@tbl", table)).ConfigureAwait(false);
        var triggers = trigRows.Select(r => new TriggerMeta
        {
            Name = r.GetValueOrDefault("name") ?? "",
            Timing = "",
            Events = "TRIGGER"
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

    public override async Task<string> GetTableDdlAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var master = $"{SqlDialect.QuoteIdent(schema, Driver)}.sqlite_master";
        var rows = await QueryRowsAsync(conn,
            $"SELECT sql FROM {master} WHERE name = @name AND type IN ('table', 'view');",
            ct, ("@name", table)).ConfigureAwait(false);
        var ddl = rows.FirstOrDefault()?.GetValueOrDefault("sql");
        if (string.IsNullOrWhiteSpace(ddl))
            throw new StructuredError("DDL_UNAVAILABLE", $"DDL not found for '{schema}.{table}'.");
        return ddl.EndsWith(';') ? ddl : ddl + ";";
    }

    public override async Task<string> GetObjectDdlAsync(DbConnection conn, string schema, string kind, string name, CancellationToken ct)
    {
        var master = $"{SqlDialect.QuoteIdent(schema, Driver)}.sqlite_master";
        var rows = await QueryRowsAsync(conn,
            $"SELECT sql FROM {master} WHERE name = @name AND type = @kind;",
            ct, ("@name", name), ("@kind", kind)).ConfigureAwait(false);
        var ddl = rows.FirstOrDefault()?.GetValueOrDefault("sql");
        if (string.IsNullOrWhiteSpace(ddl))
            throw new StructuredError("DDL_UNAVAILABLE", $"DDL not found for {kind} '{name}'.");
        return ddl.EndsWith(';') ? ddl : ddl + ";";
    }

    public override async Task<List<PlanNode>> ExplainAsync(DbConnection conn, DbTransaction? tx, string statement, string? schema, CancellationToken ct)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "EXPLAIN QUERY PLAN " + statement;
        cmd.CommandTimeout = 60;

        var nodes = new List<PlanNode>();
        var idToIndex = new Dictionary<int, int>();
        using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            int id = Convert.ToInt32(reader.GetValue(0));
            int parentId = Convert.ToInt32(reader.GetValue(1));
            string detail = reader.FieldCount >= 4 ? reader.GetValue(3)?.ToString() ?? "" : reader.GetValue(reader.FieldCount - 1)?.ToString() ?? "";

            int? parentIdx = idToIndex.TryGetValue(parentId, out var mapped) ? mapped : null;
            int idx = nodes.Count;
            idToIndex[id] = idx;
            nodes.Add(new PlanNode
            {
                Parent = parentIdx,
                Operation = detail,
                Params = "",
                Properties = []
            });
        }
        return nodes;
    }

    public override Task<CompletionModel> GetCompletionModelAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
        => BuildSqliteCompletionAsync(conn, maxTables: 500, maxColumns: DefaultMaxCompletionColumns, maxFkRows: DefaultMaxCompletionFkRows, ct);

    public async Task<CompletionModel> BuildSqliteCompletionAsync(
        DbConnection conn,
        int maxTables,
        int maxColumns,
        CancellationToken ct,
        int maxFkRows = DefaultMaxCompletionFkRows)
    {
        return await BuildSqliteCompletionAsync(conn, maxTables, maxColumns, maxFkRows, ct).ConfigureAwait(false);
    }

    public async Task<CompletionModel> BuildSqliteCompletionAsync(
        DbConnection conn,
        int maxTables,
        int maxColumns,
        int maxFkRows,
        CancellationToken ct)
    {
        var schemas = await GetSchemasAsync(conn, ct).ConfigureAwait(false);
        var defaultSchema = schemas.FirstOrDefault() ?? "main";
        var tables = new List<CompletionTable>();
        var foreignKeys = new List<ForeignKeyMeta>();
        bool truncated = false;
        int remainingCols = Math.Max(1, maxColumns);
        int remainingFkRows = Math.Max(1, maxFkRows);

        foreach (var schema in schemas)
        {
            ct.ThrowIfCancellationRequested();
            var master = $"{SqlDialect.QuoteIdent(schema, Driver)}.sqlite_master";
            var schemaLit = SqlDialect.QuoteLiteral(schema, Driver);

            // Check if column/table budget is already exhausted before scanning another schema
            if (remainingCols <= 0 || tables.Count >= maxTables)
            {
                var hasAny = await QueryRowsAsync(conn,
                    $"SELECT 1 FROM {master} WHERE type IN ('table', 'view') AND name NOT GLOB 'sqlite_*' LIMIT 1;",
                    ct).ConfigureAwait(false);
                if (hasAny.Count > 0) truncated = true;
                continue;
            }

            var colRows = await QueryRowsAsync(conn,
                $"""
                SELECT m.name AS tbl_name, m.type AS tbl_kind,
                       p.name AS col_name, p.type AS col_type, p."notnull" AS col_notnull,
                       p.dflt_value AS col_default, p.pk AS col_pk
                FROM {master} m
                JOIN pragma_table_xinfo(m.name, {schemaLit}) p ON p.hidden <> 1
                WHERE m.type IN ('table', 'view') AND m.name NOT GLOB 'sqlite_*'
                ORDER BY m.name, p.cid
                LIMIT {remainingCols + 1};
                """, ct).ConfigureAwait(false);

            if (TrimOverflowColumns(colRows, remainingCols, r => (schema, r.GetValueOrDefault("tbl_name") ?? "")))
            {
                truncated = true;
                remainingCols = 0;
            }
            else
            {
                remainingCols = Math.Max(0, remainingCols - colRows.Count);
            }

            var schemaTableNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var grp in colRows.GroupBy(r => (Name: r.GetValueOrDefault("tbl_name") ?? "", Kind: r.GetValueOrDefault("tbl_kind") ?? "table")))
            {
                if (tables.Count >= maxTables)
                {
                    truncated = true;
                    break;
                }
                var cols = grp.Select(r => new CompletionColumn
                {
                    Name = r.GetValueOrDefault("col_name") ?? "",
                    DataType = string.IsNullOrWhiteSpace(r.GetValueOrDefault("col_type")) ? "ANY" : r["col_type"]!,
                    Nullable = r.GetValueOrDefault("col_notnull") != "1" && r.GetValueOrDefault("col_pk") is null or "0",
                    PrimaryKey = int.TryParse(r.GetValueOrDefault("col_pk"), out var pk) && pk > 0,
                    HasDefault = r.GetValueOrDefault("col_default") is not null
                }).ToList();
                schemaTableNames.Add(grp.Key.Name);
                tables.Add(new CompletionTable { Schema = schema, Name = grp.Key.Name, Kind = grp.Key.Kind, Columns = cols });
            }

            if (remainingFkRows <= 0)
            {
                var hasAnyFk = await QueryRowsAsync(conn,
                    $"""
                    SELECT 1 FROM {master} m
                    JOIN pragma_foreign_key_list(m.name, {schemaLit}) f
                    WHERE m.type = 'table' AND m.name NOT GLOB 'sqlite_*'
                    LIMIT 1;
                    """, ct).ConfigureAwait(false);
                if (hasAnyFk.Count > 0) truncated = true;
                continue;
            }

            var fkRows = await QueryRowsAsync(conn,
                $"""
                SELECT m.name AS tbl_name, f.id AS fk_id, f.seq AS fk_seq,
                       f."table" AS ref_table, f."from" AS col_from, f."to" AS col_to
                FROM {master} m
                JOIN pragma_foreign_key_list(m.name, {schemaLit}) f
                WHERE m.type = 'table' AND m.name NOT GLOB 'sqlite_*'
                ORDER BY m.name, f.id, f.seq
                LIMIT {remainingFkRows + 1};
                """, ct).ConfigureAwait(false);

            if (TrimOverflowForeignKeys(fkRows, remainingFkRows, r => (schema, r.GetValueOrDefault("tbl_name") ?? "", r.GetValueOrDefault("fk_id") ?? "0")))
            {
                truncated = true;
                remainingFkRows = 0;
            }
            else
            {
                remainingFkRows = Math.Max(0, remainingFkRows - fkRows.Count);
            }

            foreach (var grp in fkRows.GroupBy(r => (Table: r.GetValueOrDefault("tbl_name") ?? "", Id: r.GetValueOrDefault("fk_id") ?? "0")))
            {
                if (!schemaTableNames.Contains(grp.Key.Table)) continue;
                var ordered = grp.ToList();
                var refTable = ordered[0].GetValueOrDefault("ref_table") ?? "";
                if (string.IsNullOrEmpty(refTable)) continue;
                var fromCols = ordered.Select(r => r.GetValueOrDefault("col_from") ?? "").ToList();
                var toCols = ordered.Select(r => r.GetValueOrDefault("col_to") ?? "").ToList();
                if (toCols.Any(string.IsNullOrEmpty))
                {
                    var refMeta = tables.FirstOrDefault(t => t.Schema == schema && string.Equals(t.Name, refTable, StringComparison.OrdinalIgnoreCase));
                    if (refMeta is not null)
                    {
                        toCols = colRows.Where(r => string.Equals(r.GetValueOrDefault("tbl_name"), refMeta.Name, StringComparison.OrdinalIgnoreCase))
                            .Select(r => (Name: r["col_name"]!, Pk: int.TryParse(r["col_pk"], out var n) ? n : 0))
                            .Where(x => x.Pk > 0).OrderBy(x => x.Pk).Select(x => x.Name).ToList();
                    }
                }
                if (toCols.Count != fromCols.Count || toCols.Any(string.IsNullOrEmpty))
                {
                    truncated = true;
                    continue;
                }
                foreignKeys.Add(new ForeignKeyMeta
                {
                    Schema = schema,
                    Table = grp.Key.Table,
                    Columns = fromCols,
                    RefSchema = schema,
                    RefTable = refTable,
                    RefColumns = toCols
                });
            }
        }

        return new CompletionModel
        {
            DefaultSchema = defaultSchema,
            Tables = tables,
            ForeignKeys = foreignKeys,
            Truncated = truncated ? true : null
        };
    }

    public override Task<DbTransaction?> BeginReadOnlyTransactionAsync(DbConnection conn, CancellationToken ct)
    {
        // SQLite connection is already opened with Mode=ReadOnly + PRAGMA query_only=ON.
        // Use a deferred transaction so SQLite never attempts to acquire a write lock.
        DbTransaction tx = ((SqliteConnection)conn).BeginTransaction(deferred: true);
        return Task.FromResult<DbTransaction?>(tx);
    }
}
