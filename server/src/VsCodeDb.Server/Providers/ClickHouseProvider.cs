namespace VsCodeDb.Server.Providers;

using System.Data.Common;
using ClickHouse.Client.ADO;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Sql;

public sealed class ClickHouseProvider : DbProviderBase
{
    public override string Driver => "clickhouse";
    public override bool SupportsEnforcedReadOnly => true;

    public override async Task<DbConnection> OpenConnectionAsync(ConnectionContext ctx, CancellationToken ct)
    {
        var src = ctx.Source;
        var protocol = src.Ssl == "verifyFull" ? "https" : "http";
        var port = ctx.Port > 0 ? ctx.Port : (protocol == "https" ? 8443 : 8123);
        var db = string.IsNullOrWhiteSpace(ctx.DatabaseOverride) ? (src.Database ?? "default") : ctx.DatabaseOverride;
        var parts = new List<string>
        {
            $"Host={ctx.Host}",
            $"Port={port}",
            $"Protocol={protocol}",
            $"Database={db}",
            $"Username={src.User ?? "default"}",
            $"Password={ctx.Password ?? ""}"
        };

        var conn = new ClickHouseConnection(string.Join(";", parts));
        if (ctx.ReadOnlyConnection)
        {
            conn.CustomSettings["readonly"] = "1";
        }
        await conn.OpenAsync(ct).ConfigureAwait(false);
        return conn;
    }

    public override async Task<string> GetVersionAsync(DbConnection conn, CancellationToken ct)
    {
        var ver = await QueryScalarStringAsync(conn, "SELECT version()", ct).ConfigureAwait(false);
        return $"ClickHouse {ver ?? "unknown"}";
    }

    public override async Task<DatabasesResult> GetDatabasesAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        var current = await QueryScalarStringAsync(conn, "SELECT currentDatabase()", ct).ConfigureAwait(false) ?? source.Database ?? "default";
        var schemas = await GetSchemasAsync(conn, ct).ConfigureAwait(false);
        return new DatabasesResult { Current = current, Names = schemas };
    }

    public override async Task<List<string>> GetSchemasAsync(DbConnection conn, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn, "SELECT name FROM system.databases ORDER BY name", ct).ConfigureAwait(false);
        return rows.Select(r => r.GetValueOrDefault("name") ?? "").Where(n => !string.IsNullOrEmpty(n)).ToList();
    }

    public override async Task<List<TableSummary>> GetTablesAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            $"SELECT name, if(engine LIKE '%View%', 'view', 'table') AS kind FROM system.tables WHERE database = {SqlDialect.QuoteLiteral(schema, Driver)} ORDER BY name",
            ct).ConfigureAwait(false);

        return rows.Select(r => new TableSummary
        {
            Name = r.GetValueOrDefault("name") ?? "",
            Kind = r.GetValueOrDefault("kind") ?? "table"
        }).ToList();
    }

    public override async Task<CompletionModel> GetCompletionModelAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        const int max = DefaultMaxCompletionColumns;
        var current = await QueryScalarStringAsync(conn, "SELECT currentDatabase()", ct).ConfigureAwait(false) ?? source.Database ?? "default";
        var rows = await QueryRowsAsync(conn, $"""
            SELECT database, table, name, type, is_in_primary_key, default_kind
            FROM system.columns
            ORDER BY database != currentDatabase(), database, table, position LIMIT {max + 1}
            """, ct).ConfigureAwait(false);
        var truncated = TrimOverflowColumns(rows, max, r => (r["database"]!, r["table"]!));
        return new CompletionModel
        {
            DefaultSchema = current,
            Truncated = truncated ? true : null,
            Tables = rows.GroupBy(r => (Schema: r["database"]!, Name: r["table"]!))
                .Select(g => new CompletionTable
                {
                    Schema = g.Key.Schema, Name = g.Key.Name,
                    Columns = g.Select(r => new CompletionColumn
                    {
                        Name = r["name"]!, DataType = r["type"]!,
                        Nullable = r["type"]!.StartsWith("Nullable(", StringComparison.Ordinal),
                        PrimaryKey = r["is_in_primary_key"] is "1" or "true",
                        HasDefault = !string.IsNullOrEmpty(r["default_kind"])
                    }).ToList()
                }).ToList()
        };
    }

    public override async Task<TableDetails> GetTableDetailsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var sLit = SqlDialect.QuoteLiteral(schema, Driver);
        var tLit = SqlDialect.QuoteLiteral(table, Driver);

        var tblRows = await QueryRowsAsync(conn,
            $"SELECT comment FROM system.tables WHERE database = {sLit} AND name = {tLit}", ct).ConfigureAwait(false);
        var comment = tblRows.FirstOrDefault()?.GetValueOrDefault("comment");
        if (string.IsNullOrEmpty(comment)) comment = null;

        var colRows = await QueryRowsAsync(conn,
            $"SELECT name, type, default_expression, default_kind, is_in_primary_key, is_in_partition_key, is_in_sorting_key, comment FROM system.columns WHERE database = {sLit} AND table = {tLit} ORDER BY position",
            ct).ConfigureAwait(false);

        var columns = colRows.Select(r =>
        {
            var type = r.GetValueOrDefault("type") ?? "";
            var def = r.GetValueOrDefault("default_expression");
            var colComment = r.GetValueOrDefault("comment");
            return new DetailColumn
            {
                Name = r.GetValueOrDefault("name") ?? "",
                DataType = type,
                Nullable = type.StartsWith("Nullable(", StringComparison.OrdinalIgnoreCase),
                Generated = r.GetValueOrDefault("default_kind") is "ALIAS" or "MATERIALIZED" or "EPHEMERAL",
                MutationKey = r.GetValueOrDefault("is_in_partition_key") is "1" or "true" ||
                              r.GetValueOrDefault("is_in_sorting_key") is "1" or "true",
                Default = string.IsNullOrEmpty(def) ? null : def,
                PrimaryKey = r.GetValueOrDefault("is_in_primary_key") is "1" or "true",
                Comment = string.IsNullOrEmpty(colComment) ? null : colComment
            };
        }).ToList();

        var pkCols = columns.Where(c => c.PrimaryKey).Select(c => c.Name).ToList();
        var indexes = new List<DetailIndex>();
        if (pkCols.Count > 0)
        {
            indexes.Add(new DetailIndex { Name = "PRIMARY", Unique = false, Columns = pkCols, Key = "primary" });
        }

        return new TableDetails
        {
            Comment = comment,
            Columns = columns,
            Indexes = indexes,
            ForeignKeys = [],
            Triggers = []
        };
    }

    public override async Task<string> GetTableDdlAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var ddl = await QueryScalarStringAsync(conn,
            $"SHOW CREATE TABLE {SqlDialect.QualifyTable(schema, table, Driver)}", ct).ConfigureAwait(false);
        if (!string.IsNullOrWhiteSpace(ddl)) return ddl + ";";
        throw new StructuredError("DDL_UNAVAILABLE", $"DDL not available for '{schema}.{table}'.");
    }

    public override async Task<List<PlanNode>> ExplainAsync(DbConnection conn, DbTransaction? tx, string statement, string? schema, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn, "EXPLAIN " + statement, ct).ConfigureAwait(false);
        return ExplainParser.ParsePlainLines(rows.Select(r => r.Values.FirstOrDefault() ?? ""), "ClickHouse Plan");
    }
}
