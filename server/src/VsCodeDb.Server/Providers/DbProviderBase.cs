namespace VsCodeDb.Server.Providers;

using System.Data;
using System.Data.Common;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Sql;

/// <summary>
/// Shared ADO.NET execution engine with streaming row/cell/memory bounds,
/// lossless value formatting, cancellation propagation, paging, and transactional grid edits.
/// </summary>
public abstract partial class DbProviderBase : IDbProvider
{
    public abstract string Driver { get; }
    public virtual bool SupportsEnforcedReadOnly => false;

    public abstract Task<DbConnection> OpenConnectionAsync(ConnectionContext ctx, CancellationToken ct);
    public abstract Task<string> GetVersionAsync(DbConnection conn, CancellationToken ct);
    public abstract Task<List<string>> GetSchemasAsync(DbConnection conn, CancellationToken ct);
    public abstract Task<List<TableSummary>> GetTablesAsync(DbConnection conn, string schema, CancellationToken ct);
    public abstract Task<TableDetails> GetTableDetailsAsync(DbConnection conn, string schema, string table, CancellationToken ct);
    public abstract Task<string> GetTableDdlAsync(DbConnection conn, string schema, string table, CancellationToken ct);
    public abstract Task<List<PlanNode>> ExplainAsync(DbConnection conn, DbTransaction? tx, string statement, string? schema, CancellationToken ct);

    public virtual Task<DatabasesResult> GetDatabasesAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        var current = source.Database ?? "";
        return Task.FromResult(new DatabasesResult { Current = current, Names = string.IsNullOrEmpty(current) ? [] : [current] });
    }

    public virtual async Task CreateDatabaseAsync(DbConnection conn, string statement, CancellationToken ct)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = statement;
        cmd.CommandTimeout = 120;
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public virtual async Task DropDatabaseAsync(DbConnection conn, string statement, CancellationToken ct)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = statement;
        cmd.CommandTimeout = 120;
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public virtual Task<List<GrantMeta>> GetTableGrantsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
        => Task.FromResult(new List<GrantMeta>());

    public virtual Task<SchemaObjects> GetSchemaObjectsAsync(DbConnection conn, string schema, CancellationToken ct)
        => Task.FromResult(new SchemaObjects());

    public virtual Task<string> GetObjectDdlAsync(DbConnection conn, string schema, string kind, string name, CancellationToken ct)
        => throw new StructuredError("DDL_UNAVAILABLE", $"Object DDL for {kind} '{name}' is not supported on {Driver}.");

    public virtual Task SetActiveSchemaAsync(DbConnection conn, DbTransaction? tx, string schema, CancellationToken ct)
        => Task.CompletedTask;

    public virtual Task<DbTransaction?> BeginReadOnlyTransactionAsync(DbConnection conn, CancellationToken ct)
        => Task.FromResult<DbTransaction?>(null);

    protected const int DefaultMaxCompletionColumns = 10_000;
    protected const int DefaultMaxCompletionFkRows = 5_000;

    /// <summary>
    /// Detects limit overflow on an ordered (N+1) column result and drops any trailing partial table
    /// split across the truncation boundary so callers never receive half a table.
    /// </summary>
    protected static bool TrimOverflowColumns(
        List<Dictionary<string, string?>> rows,
        int maxRows,
        Func<Dictionary<string, string?>, (string Schema, string Table)> tableKey)
    {
        if (rows.Count <= maxRows) return false;
        var overflowKey = tableKey(rows[maxRows]);
        rows.RemoveRange(maxRows, rows.Count - maxRows);
        // Drop rows belonging to the split trailing table (keep if it is the sole table in the result).
        if (rows.Count > 0 && tableKey(rows[^1]) == overflowKey && rows.Any(r => tableKey(r) != overflowKey))
        {
            while (rows.Count > 0 && tableKey(rows[^1]) == overflowKey)
            {
                rows.RemoveAt(rows.Count - 1);
            }
        }
        return true;
    }

    /// <summary>
    /// Detects limit overflow on an ordered (N+1) foreign-key column result and drops any trailing
    /// partial composite FK split across the truncation boundary.
    /// </summary>
    protected static bool TrimOverflowForeignKeys(
        List<Dictionary<string, string?>> rows,
        int maxRows,
        Func<Dictionary<string, string?>, (string Schema, string Table, string FkId)> fkKey)
    {
        if (rows.Count <= maxRows) return false;
        var overflowKey = fkKey(rows[maxRows]);
        rows.RemoveRange(maxRows, rows.Count - maxRows);
        while (rows.Count > 0 && fkKey(rows[^1]) == overflowKey)
        {
            rows.RemoveAt(rows.Count - 1);
        }
        return true;
    }

    // Completion runs in the background. Providers must supply a bounded catalog query
    // instead of falling back to a detail query for each table.
    public abstract Task<CompletionModel> GetCompletionModelAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct);

    protected virtual void CancelCommand(DbConnection conn, DbCommand cmd)
    {
        try { cmd.Cancel(); } catch { }
    }

    // Default System.Text.Json escaping needs at most six bytes per UTF-16 unit.
    // Fast-path printable safe ASCII without per-char encoder calls.
    private static long EscapedBytes(string text)
    {
        long bytes = text.Length;
        var span = text.AsSpan();
        for (int i = 0; i < span.Length; i++)
        {
            char ch = span[i];
            if (ch < 0x20 || ch >= 0x7F || ch is '"' or '\\' or '<' or '>' or '&' or '\'' or '+')
            {
                bytes += 5;
            }
        }
        return bytes;
    }

    public virtual async Task<QueryResultPayload> ExecuteStatementAsync(
        DbConnection conn,
        DbTransaction? tx,
        string sql,
        ExecuteOptions options,
        CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        if (tx is not null) cmd.Transaction = tx;
        cmd.CommandTimeout = Math.Clamp(options.TimeoutSeconds, 1, 600);

        using var cancelReg = ct.Register(() => CancelCommand(conn, cmd));

        using var reader = await cmd.ExecuteReaderAsync(CommandBehavior.Default, ct).ConfigureAwait(false);

        if (reader.FieldCount == 0)
        {
            sw.Stop();
            var affected = reader.RecordsAffected >= 0 ? reader.RecordsAffected : 0;
            return new QueryResultPayload
            {
                Affected = affected,
                ElapsedMs = sw.ElapsedMilliseconds
            };
        }

        int fieldCount = reader.FieldCount;
        var columns = new List<ColumnMeta>(fieldCount);
        for (int i = 0; i < fieldCount; i++)
        {
            string typeName;
            try { typeName = reader.GetDataTypeName(i); }
            catch { typeName = reader.GetFieldType(i)?.Name ?? "text"; }

            columns.Add(new ColumnMeta
            {
                Name = reader.GetName(i),
                TypeName = string.IsNullOrWhiteSpace(typeName) ? "text" : typeName
            });
        }

        var maxRows = Math.Max(1, options.MaxRows);
        var cellLimit = Math.Max(64, options.CellLimit);
        var rows = new List<List<string?>>(Math.Min(maxRows, 256));
        var truncated = new List<CutCell>();
        var hasMore = false;
        long totalBytes = 128 + columns.Sum(c => 32 + EscapedBytes(c.Name) + EscapedBytes(c.TypeName));
        if (totalBytes > options.MaxResultBytes)
            throw new StructuredError("RESULT_TOO_LARGE", "Result columns exceeded the byte limit.");

        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            if (rows.Count >= maxRows)
            {
                hasMore = true;
                break;
            }

            var row = new List<string?>(fieldCount);
            totalBytes += 3;
            int rowIdx = rows.Count;
            for (int colIdx = 0; colIdx < fieldCount; colIdx++)
            {
                totalBytes += 5; // null plus separator, or quotes and array framing
                if (totalBytes > options.MaxResultBytes)
                    throw new StructuredError("RESULT_TOO_LARGE", "Query result exceeded the byte limit.");
                if (reader.IsDBNull(colIdx))
                {
                    row.Add(null);
                    continue;
                }

                var formatted = FormatCellValue(reader.GetValue(colIdx));
                if (formatted.Length > cellLimit)
                {
                    totalBytes += 64;
                    truncated.Add(new CutCell
                    {
                        Row = rowIdx,
                        Column = colIdx,
                        Length = formatted.Length
                    });
                    formatted = SafeUtf16Prefix(formatted, cellLimit);
                }

                totalBytes += EscapedBytes(formatted);
                if (totalBytes > options.MaxResultBytes)
                {
                    throw new StructuredError(
                        "RESULT_TOO_LARGE",
                        "Query result exceeded the safe memory limit. Use fewer rows or select fewer columns.");
                }

                row.Add(formatted);
            }
            rows.Add(row);
        }

        sw.Stop();
        return new QueryResultPayload
        {
            EstimatedBytes = totalBytes,
            Columns = columns,
            Rows = rows,
            HasMore = hasMore,
            Truncated = truncated,
            ElapsedMs = sw.ElapsedMilliseconds
        };
    }

    public virtual async Task<TablePageResult> GetTablePageAsync(
        DbConnection conn,
        string schema,
        string table,
        int offset,
        int limit,
        List<SortSpec> sort,
        string? filter,
        CancellationToken ct,
        bool defaultPrimaryKeySort = false)
    {
        var details = await GetTableDetailsAsync(conn, schema, table, ct).ConfigureAwait(false);
        var sortTuples = sort.Count > 0
            ? sort.Select(s => (s.Column, s.Descending)).ToList()
            : defaultPrimaryKeySort
                ? details.Columns.Where(c => c.PrimaryKey).Select(c => (c.Name, false)).ToList()
                : [];
        var legacyOracle = Driver == "oracle" && int.TryParse(conn.ServerVersion.Split('.')[0], out var major) && major < 12;
        var sql = SqlDialect.BuildPagedSelect(Driver, schema, table, filter, sortTuples, Math.Max(0, offset),
            Math.Clamp(limit, 1, 1000), legacyOracle ? details.Columns.Select(c => c.Name).ToList() : null);
        var payload = await ExecuteStatementAsync(conn, null, sql, new ExecuteOptions(limit, int.MaxValue, 120), ct).ConfigureAwait(false);
        return new TablePageResult
        {
            Result = payload,
            Details = details,
            Offset = Math.Max(0, offset)
        };
    }

    public virtual async Task<long> ApplyTableEditsAsync(
        DbConnection conn,
        DbTransaction? existingTx,
        string schema,
        string table,
        List<TableEdit> edits,
        CancellationToken ct,
        List<string>? resultKey = null)
    {
        if (edits.Count == 0) return 0;
        if (resultKey != null)
        {
            if (existingTx != null || Driver is not ("mysql" or "sqlite"))
                throw new StructuredError("INVALID_EDIT", "Result saves require a separate automatic transaction on MySQL or SQLite.");
            return await ApplyResultEditsAsync(conn, schema, table, edits, resultKey, ct).ConfigureAwait(false);
        }

        var details = await GetTableDetailsAsync(conn, schema, table, ct).ConfigureAwait(false);
        return await ExecuteEditsAsync(conn, existingTx, schema, table, details, edits, ct).ConfigureAwait(false);
    }

    private async Task<long> ExecuteEditsAsync(DbConnection conn, DbTransaction? existingTx, string schema, string table,
        TableDetails details, List<TableEdit> edits, CancellationToken ct)
    {
        var colTypes = details.Columns.ToDictionary(c => c.Name, c => c.DataType, StringComparer.OrdinalIgnoreCase);

        var generated = details.Columns.Where(c => c.Generated == true).Select(c => c.Name).ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (edits.Any(e => e.Values?.Any(v => generated.Contains(v.Column)) == true))
            throw new StructuredError("GENERATED_COLUMN", "Generated columns cannot be edited.");
        var ownTx = existingTx is null;
        var tx = existingTx ?? await conn.BeginTransactionAsync(ct).ConfigureAwait(false);
        long totalAffected = 0;

        try
        {
            var qualified = SqlDialect.QualifyTable(schema, table, Driver);
            foreach (var edit in edits)
            {
                ct.ThrowIfCancellationRequested();
                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandTimeout = 120;

                if (edit.Kind == "update")
                {
                    if (edit.Key is null || edit.Key.Count == 0 || edit.Values is null || edit.Values.Count == 0)
                        throw new StructuredError("INVALID_EDIT", "Update edit requires key and values.");

                    var setClauses = new List<string>();
                    int pIdx = 0;
                    foreach (var v in edit.Values)
                    {
                        colTypes.TryGetValue(v.Column, out var dt);
                        var pName = AddTypedParameter(cmd, pIdx++, v.Value, dt);
                        setClauses.Add($"{SqlDialect.QuoteIdent(v.Column, Driver)} = {pName}");
                    }
                    var predicate = EditPredicate(cmd, edit.Key, colTypes, pIdx);
                    cmd.CommandText = $"UPDATE {qualified} SET {string.Join(", ", setClauses)} WHERE {predicate}";
                }
                else if (edit.Kind == "delete")
                {
                    if (edit.Key is null || edit.Key.Count == 0)
                        throw new StructuredError("INVALID_EDIT", "Delete edit requires a key.");
                    cmd.CommandText = $"DELETE FROM {qualified} WHERE {EditPredicate(cmd, edit.Key, colTypes, 0)}";
                }
                else if (edit.Kind == "insert")
                {
                    if (edit.Values is null || edit.Values.Count == 0)
                        throw new StructuredError("INVALID_EDIT", "Insert edit requires column values.");

                    var colNames = new List<string>();
                    var valParams = new List<string>();
                    int pIdx = 0;
                    foreach (var v in edit.Values)
                    {
                        colTypes.TryGetValue(v.Column, out var dt);
                        colNames.Add(SqlDialect.QuoteIdent(v.Column, Driver));
                        valParams.Add(AddTypedParameter(cmd, pIdx++, v.Value, dt));
                    }
                    cmd.CommandText = $"INSERT INTO {qualified} ({string.Join(", ", colNames)}) VALUES ({string.Join(", ", valParams)})";
                }
                else
                {
                    throw new StructuredError("INVALID_EDIT", $"Unknown edit kind '{edit.Kind}'.");
                }

                var affected = await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
                if (edit.Kind is "update" or "delete" && affected != 1)
                {
                    throw new StructuredError("STALE_ROW", $"Row {edit.Kind} changed {affected} row(s); data may have changed concurrently.");
                }
                // Non-strict MySQL can silently shorten text or coerce a value.
                if (Driver == "mysql" && (await QueryRowsAsync(conn, tx, "SHOW WARNINGS", ct)).Count != 0)
                    throw new StructuredError("MYSQL_WARNING", "MySQL reported a warning while saving. Check value lengths and types.");
                totalAffected += Math.Max(0, affected);
            }

            if (ownTx)
            {
                await tx.CommitAsync(ct).ConfigureAwait(false);
            }
            return totalAffected;
        }
        catch
        {
            if (ownTx)
            {
                try { await tx.RollbackAsync(CancellationToken.None).ConfigureAwait(false); } catch { }
            }
            throw;
        }
        finally
        {
            if (ownTx) await tx.DisposeAsync().ConfigureAwait(false);
        }
    }

    protected virtual string ParameterPrefix => Driver == "oracle" ? ":p" : "@p";

    protected virtual string AddTypedParameter(DbCommand cmd, int index, string? value, string? dataType)
    {
        var name = ParameterPrefix + index.ToString(CultureInfo.InvariantCulture);
        var p = cmd.CreateParameter();
        p.ParameterName = Driver == "oracle" ? $"p{index}" : name;
        p.Value = ConvertTypedValue(value, dataType);
        cmd.Parameters.Add(p);
        return name;
    }

    private static object ConvertTypedValue(string? value, string? dataType)
    {
        if (value is null) return DBNull.Value;
        if (string.IsNullOrWhiteSpace(dataType)) return value;
        var dt = dataType.Trim().ToUpperInvariant();
        if (dt.StartsWith("INT") || dt.StartsWith("BIGINT") || dt.StartsWith("SMALLINT") || dt.StartsWith("TINYINT") || dt.StartsWith("SERIAL") || dt.StartsWith("BIGSERIAL"))
        {
            if (long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var l)) return l;
        }
        else if (dt.StartsWith("DECIMAL") || dt.StartsWith("NUMERIC") || dt.StartsWith("NUMBER"))
        {
            if (value.Contains(','))
                throw new StructuredError("INVALID_NUMBER", "Use a decimal point without grouping separators.");
            if (decimal.TryParse(value, NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var d)) return d;
        }
        else if (dt.StartsWith("REAL") || dt.StartsWith("FLOAT") || dt.StartsWith("DOUBLE"))
        {
            if (double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var dbl)) return dbl;
        }
        else if (dt.StartsWith("BOOL"))
        {
            if (bool.TryParse(value, out var b)) return b;
        }
        return value;
    }

    protected static Task<List<Dictionary<string, string?>>> QueryRowsAsync(
        DbConnection conn, string sql, CancellationToken ct, params (string Name, object? Value)[] parameters)
        => QueryRowsAsync(conn, null, sql, ct, parameters);

    protected static async Task<List<Dictionary<string, string?>>> QueryRowsAsync(
        DbConnection conn,
        DbTransaction? tx,
        string sql,
        CancellationToken ct,
        params (string Name, object? Value)[] parameters)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        cmd.CommandTimeout = 60;
        foreach (var (name, val) in parameters)
        {
            var p = cmd.CreateParameter();
            p.ParameterName = name;
            p.Value = val ?? DBNull.Value;
            cmd.Parameters.Add(p);
        }

        var list = new List<Dictionary<string, string?>>();
        using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        int fieldCount = reader.FieldCount;
        var names = new string[fieldCount];
        for (int i = 0; i < fieldCount; i++) names[i] = reader.GetName(i);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            var dict = new Dictionary<string, string?>(fieldCount, StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < fieldCount; i++)
            {
                dict[names[i]] = reader.IsDBNull(i)
                    ? null
                    : FormatCellValue(reader.GetValue(i));
            }
            list.Add(dict);
        }
        return list;
    }

    protected static async Task<List<List<Dictionary<string, string?>>>> QueryMultiResultRowsAsync(
        DbConnection conn,
        DbTransaction? tx,
        string sql,
        CancellationToken ct,
        params (string Name, object? Value)[] parameters)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        cmd.CommandTimeout = 60;
        foreach (var (name, val) in parameters)
        {
            var p = cmd.CreateParameter();
            p.ParameterName = name;
            p.Value = val ?? DBNull.Value;
            cmd.Parameters.Add(p);
        }

        var sets = new List<List<Dictionary<string, string?>>>();
        using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        do
        {
            var list = new List<Dictionary<string, string?>>();
            int fieldCount = reader.FieldCount;
            var names = new string[fieldCount];
            for (int i = 0; i < fieldCount; i++) names[i] = reader.GetName(i);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                var dict = new Dictionary<string, string?>(fieldCount, StringComparer.OrdinalIgnoreCase);
                for (int i = 0; i < fieldCount; i++)
                {
                    dict[names[i]] = reader.IsDBNull(i)
                        ? null
                        : FormatCellValue(reader.GetValue(i));
                }
                list.Add(dict);
            }
            sets.Add(list);
        }
        while (await reader.NextResultAsync(ct).ConfigureAwait(false));
        return sets;
    }

    protected static async Task<string?> QueryScalarStringAsync(DbConnection conn, string sql, CancellationToken ct)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.CommandTimeout = 30;
        var val = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
        return val is null or DBNull ? null : FormatCellValue(val);
    }

    public static string FormatCellValue(object value) => value switch
    {
        string s => s,
        int i => i.ToString(CultureInfo.InvariantCulture),
        long l => l.ToString(CultureInfo.InvariantCulture),
        bool b => b ? "true" : "false",
        byte[] bytes => "0x" + Convert.ToHexString(bytes),
        DateTime dt => dt.Kind == DateTimeKind.Utc
            ? dt.ToString("yyyy-MM-ddTHH:mm:ss.FFFFFFFZ", CultureInfo.InvariantCulture)
            : dt.ToString("yyyy-MM-dd HH:mm:ss.FFFFFF", CultureInfo.InvariantCulture).TrimEnd('.'),
        DateTimeOffset dto => dto.ToString("yyyy-MM-ddTHH:mm:ss.FFFFFFFzzz", CultureInfo.InvariantCulture),
        DateOnly d => d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
        TimeOnly t => t.ToString("HH:mm:ss.FFFFFF", CultureInfo.InvariantCulture).TrimEnd('.'),
        decimal dec => dec.ToString(CultureInfo.InvariantCulture),
        double dbl => dbl.ToString("G17", CultureInfo.InvariantCulture),
        float flt => flt.ToString("G9", CultureInfo.InvariantCulture),
        IFormattable f => f.ToString(null, CultureInfo.InvariantCulture),
        _ => value.ToString() ?? ""
    };

    private static string SafeUtf16Prefix(string s, int maxUnits)
    {
        if (s.Length <= maxUnits) return s;
        if (maxUnits > 0 && char.IsHighSurrogate(s[maxUnits - 1]))
        {
            return s[..(maxUnits - 1)];
        }
        return s[..maxUnits];
    }
}
