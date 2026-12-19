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
public abstract class DbProviderBase : IDbProvider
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

    public virtual async Task<CompletionModel> GetCompletionModelAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        const int maxSchemas = 20;
        const int maxTablesPerSchema = 250;
        var schemas = await GetSchemasAsync(conn, ct).ConfigureAwait(false);
        var defaultSchema = schemas.FirstOrDefault() ?? "";
        var tables = new List<CompletionTable>();
        var foreignKeys = new List<ForeignKeyMeta>();
        var truncated = schemas.Count > maxSchemas;

        foreach (var schema in schemas.Take(maxSchemas))
        {
            ct.ThrowIfCancellationRequested();
            var list = await GetTablesAsync(conn, schema, ct).ConfigureAwait(false);
            if (list.Count > maxTablesPerSchema) truncated = true;
            foreach (var t in list.Take(maxTablesPerSchema))
            {
                ct.ThrowIfCancellationRequested();
                try
                {
                    var details = await GetTableDetailsAsync(conn, schema, t.Name, ct).ConfigureAwait(false);
                    tables.Add(new CompletionTable
                    {
                        Schema = schema,
                        Name = t.Name,
                        Kind = t.Kind,
                        Columns = details.Columns.Select(c => new CompletionColumn
                        {
                            Name = c.Name,
                            DataType = c.DataType,
                            Nullable = c.Nullable,
                            PrimaryKey = c.PrimaryKey,
                            HasDefault = c.Default is not null
                        }).ToList()
                    });
                    foreignKeys.AddRange(details.ForeignKeys);
                }
                catch
                {
                    // Skip unreadable table rather than failing entire completion model.
                }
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

    protected virtual void CancelCommand(DbConnection conn, DbCommand cmd)
    {
        try { cmd.Cancel(); } catch { }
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

        var columns = new List<ColumnMeta>(reader.FieldCount);
        for (int i = 0; i < reader.FieldCount; i++)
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

        var rows = new List<List<string?>>();
        var truncated = new List<CutCell>();
        var hasMore = false;
        long totalBytes = 0;
        var maxRows = Math.Max(1, options.MaxRows);
        var cellLimit = Math.Max(64, options.CellLimit);

        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            if (rows.Count >= maxRows)
            {
                hasMore = true;
                break;
            }

            var row = new List<string?>(reader.FieldCount);
            int rowIdx = rows.Count;
            for (int colIdx = 0; colIdx < reader.FieldCount; colIdx++)
            {
                if (await reader.IsDBNullAsync(colIdx, ct).ConfigureAwait(false))
                {
                    row.Add(null);
                    continue;
                }

                var formatted = FormatCellValue(reader.GetValue(colIdx));
                if (formatted.Length > cellLimit)
                {
                    truncated.Add(new CutCell
                    {
                        Row = rowIdx,
                        Column = colIdx,
                        Length = formatted.Length
                    });
                    formatted = SafeUtf16Prefix(formatted, cellLimit);
                }

                totalBytes += Encoding.UTF8.GetByteCount(formatted) + 8;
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
        CancellationToken ct)
    {
        var details = await GetTableDetailsAsync(conn, schema, table, ct).ConfigureAwait(false);
        var sortTuples = sort.Select(s => (s.Column, s.Descending)).ToList();
        var sql = SqlDialect.BuildPagedSelect(Driver, schema, table, filter, sortTuples, Math.Max(0, offset), Math.Clamp(limit, 1, 1000));
        var payload = await ExecuteStatementAsync(conn, null, sql, new ExecuteOptions(limit, 32768, 120), ct).ConfigureAwait(false);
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
        CancellationToken ct)
    {
        if (edits.Count == 0) return 0;

        var details = await GetTableDetailsAsync(conn, schema, table, ct).ConfigureAwait(false);
        var colTypes = details.Columns.ToDictionary(c => c.Name, c => c.DataType, StringComparer.OrdinalIgnoreCase);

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
                    var whereClauses = new List<string>();
                    foreach (var k in edit.Key)
                    {
                        if (k.Value is null)
                        {
                            whereClauses.Add($"{SqlDialect.QuoteIdent(k.Column, Driver)} IS NULL");
                        }
                        else
                        {
                            colTypes.TryGetValue(k.Column, out var dt);
                            var pName = AddTypedParameter(cmd, pIdx++, k.Value, dt);
                            whereClauses.Add($"{SqlDialect.QuoteIdent(k.Column, Driver)} = {pName}");
                        }
                    }
                    cmd.CommandText = $"UPDATE {qualified} SET {string.Join(", ", setClauses)} WHERE {string.Join(" AND ", whereClauses)}";
                }
                else if (edit.Kind == "delete")
                {
                    if (edit.Key is null || edit.Key.Count == 0)
                        throw new StructuredError("INVALID_EDIT", "Delete edit requires primary key.");

                    var whereClauses = new List<string>();
                    int pIdx = 0;
                    foreach (var k in edit.Key)
                    {
                        if (k.Value is null)
                        {
                            whereClauses.Add($"{SqlDialect.QuoteIdent(k.Column, Driver)} IS NULL");
                        }
                        else
                        {
                            colTypes.TryGetValue(k.Column, out var dt);
                            var pName = AddTypedParameter(cmd, pIdx++, k.Value, dt);
                            whereClauses.Add($"{SqlDialect.QuoteIdent(k.Column, Driver)} = {pName}");
                        }
                    }
                    cmd.CommandText = $"DELETE FROM {qualified} WHERE {string.Join(" AND ", whereClauses)}";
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
            if (decimal.TryParse(value, NumberStyles.Number, CultureInfo.InvariantCulture, out var d)) return d;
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

    protected static async Task<List<Dictionary<string, string?>>> QueryRowsAsync(
        DbConnection conn,
        string sql,
        CancellationToken ct,
        params (string Name, object? Value)[] parameters)
    {
        using var cmd = conn.CreateCommand();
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
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            var dict = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < reader.FieldCount; i++)
            {
                dict[reader.GetName(i)] = await reader.IsDBNullAsync(i, ct).ConfigureAwait(false)
                    ? null
                    : FormatCellValue(reader.GetValue(i));
            }
            list.Add(dict);
        }
        return list;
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
