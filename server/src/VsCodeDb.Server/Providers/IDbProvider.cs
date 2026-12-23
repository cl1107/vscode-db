namespace VsCodeDb.Server.Providers;

using System.Data.Common;
using VsCodeDb.Server.Protocol;

public sealed record ConnectionContext(
    DataSourceProfile Source,
    string Host,
    int Port,
    string? DatabaseOverride,
    string? Password,
    bool ReadOnlyConnection,
    string? TnsAdmin
);

public sealed record ExecuteOptions(
    int MaxRows,
    int CellLimit,
    int TimeoutSeconds = 120,
    long MaxResultBytes = 32 * 1024 * 1024
);

public interface IDiagramProvider
{
    Task<List<TableDetails>> GetDiagramAsync(DbConnection conn, string schema, List<string> tables, CancellationToken ct);
}

/// <summary>
/// Clean provider boundary for each supported database engine.
/// Adding a new database requires implementing this interface (or subclassing DbProviderBase)
/// and registering it in ProviderRegistry.
/// </summary>
public interface IDbProvider
{
    string Driver { get; }
    /// <summary>
    /// True only when the database engine/driver itself enforces read-only semantics
    /// (not merely client-side keyword filtering or read-replica routing hints).
    /// </summary>
    bool SupportsSingleAgentStatement => Driver != "sqlServer";
    bool SupportsEnforcedReadOnly { get; }

    Task<DbConnection> OpenConnectionAsync(ConnectionContext ctx, CancellationToken ct);
    Task<string> GetVersionAsync(DbConnection conn, CancellationToken ct);

    Task<DatabasesResult> GetDatabasesAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct);
    Task CreateDatabaseAsync(DbConnection conn, string statement, CancellationToken ct);
    Task DropDatabaseAsync(DbConnection conn, string statement, CancellationToken ct);

    Task<List<string>> GetSchemasAsync(DbConnection conn, CancellationToken ct);
    Task<List<TableSummary>> GetTablesAsync(DbConnection conn, string schema, CancellationToken ct);
    Task<TableDetails> GetTableDetailsAsync(DbConnection conn, string schema, string table, CancellationToken ct);
    Task<List<GrantMeta>> GetTableGrantsAsync(DbConnection conn, string schema, string table, CancellationToken ct);
    Task<SchemaObjects> GetSchemaObjectsAsync(DbConnection conn, string schema, CancellationToken ct);
    Task<string> GetTableDdlAsync(DbConnection conn, string schema, string table, CancellationToken ct);
    Task<string> GetObjectDdlAsync(DbConnection conn, string schema, string kind, string name, CancellationToken ct);
    Task<CompletionModel> GetCompletionModelAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct);

    Task SetActiveSchemaAsync(DbConnection conn, DbTransaction? tx, string schema, CancellationToken ct);
    Task<DbTransaction?> BeginReadOnlyTransactionAsync(DbConnection conn, CancellationToken ct);

    Task<QueryResultPayload> ExecuteStatementAsync(
        DbConnection conn,
        DbTransaction? tx,
        string sql,
        ExecuteOptions options,
        CancellationToken ct);

    Task<List<PlanNode>> ExplainAsync(
        DbConnection conn,
        DbTransaction? tx,
        string statement,
        string? schema,
        CancellationToken ct);

    Task<TablePageResult> GetTablePageAsync(
        DbConnection conn,
        string schema,
        string table,
        int offset,
        int limit,
        List<SortSpec> sort,
        string? filter,
        CancellationToken ct,
        bool defaultPrimaryKeySort = false);

    Task<long> ApplyTableEditsAsync(
        DbConnection conn,
        DbTransaction? existingTx,
        string schema,
        string table,
        List<TableEdit> edits,
        CancellationToken ct,
        List<string>? resultKey = null);
}
