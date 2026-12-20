namespace VsCodeDb.Server.Providers;

using System.Data;
using System.Data.Common;
using System.Text.RegularExpressions;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Sql;

public abstract partial class DbProviderBase
{
    protected virtual Task<TableDetails> ReadDetailsAsync(DbConnection conn, DbTransaction? tx, string schema,
        string table, CancellationToken ct) => throw new NotSupportedException();

    // Use exactly the same predicate and parameter types for the locking read and the write.
    private string EditPredicate(DbCommand cmd, List<KeyPairValue> fields, Dictionary<string, string> types, int index)
    {
        return string.Join(" AND ", fields.Select(field =>
        {
            var name = SqlDialect.QuoteIdent(field.Column, Driver);
            if (field.Value == null) return $"{name} IS NULL";
            var param = AddTypedParameter(cmd, index++, field.Value, types.GetValueOrDefault(field.Column));
            return $"{name} = {param}";
        }));
    }

    private async Task<long> ApplyResultEditsAsync(DbConnection conn, string schema, string table,
        List<TableEdit> edits, List<string> key, CancellationToken ct)
    {
        var mysql = Driver == "mysql";
        if (mysql)
        {
            // START TRANSACTION would implicitly commit a raw BEGIN. A next-transaction
            // SET (without SESSION) is forbidden while a transaction is active.
            if (await QueryScalarStringAsync(conn, "SELECT @@session.autocommit", ct) != "1")
                throw new StructuredError("MANUAL_TRANSACTION", "Enable auto-commit before editing results.");
            using var guard = conn.CreateCommand();
            guard.CommandText = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ";
            await guard.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        // Microsoft.Data.Sqlite starts a non-deferred writer transaction for Serializable.
        await using var tx = await conn.BeginTransactionAsync(mysql ? IsolationLevel.RepeatableRead : IsolationLevel.Serializable, ct);
        var qualified = SqlDialect.QualifyTable(schema, table, Driver);
        if (mysql)
        {
            // Hold a metadata lock before reading INFORMATION_SCHEMA. A temporary table
            // can shadow a real table even when the schema is explicitly qualified.
            await QueryRowsAsync(conn, tx, $"SELECT 1 FROM {qualified} WHERE 1=0", ct);
            var ddl = await QueryRowsAsync(conn, tx, $"SHOW CREATE TABLE {qualified}", ct);
            if (ddl.SingleOrDefault()?.GetValueOrDefault("Create Table")?.StartsWith("CREATE TABLE ", StringComparison.OrdinalIgnoreCase) != true)
                throw new StructuredError("INVALID_EDIT", "Only permanent InnoDB tables support result editing.");
        }
        else
        {
            var db = SqlDialect.QuoteIdent(schema, Driver);
            var tables = await QueryRowsAsync(conn, tx, $"PRAGMA {db}.table_list({SqlDialect.QuoteIdent(table, Driver)})", ct);
            if (schema == "main" && (await QueryRowsAsync(conn, tx,
                "SELECT 1 FROM temp.sqlite_schema WHERE name = @name COLLATE NOCASE AND type IN ('table','view')",
                ct, ("@name", table))).Count > 0)
                throw new StructuredError("INVALID_EDIT", "A temporary object shadows the table. Close it and rerun the SELECT.");
            var journal = await QueryRowsAsync(conn, tx, $"PRAGMA {db}.journal_mode", ct);
            if (tables.Count != 1 || tables[0].GetValueOrDefault("type") != "table" ||
                journal.Count != 1 || journal[0].GetValueOrDefault("journal_mode") is null or "off")
                throw new StructuredError("INVALID_EDIT", "Result editing requires an ordinary SQLite table with rollback support.");
        }

        var details = await ReadDetailsAsync(conn, tx, schema, table, ct);
        if (mysql && !string.Equals(details.Engine, "InnoDB", StringComparison.OrdinalIgnoreCase))
            throw new StructuredError("INVALID_EDIT", "Saving a MySQL result requires a verified InnoDB base table.");

        var types = details.Columns.ToDictionary(c => c.Name, c => c.DataType, StringComparer.Ordinal);
        var primary = details.Columns.Where(c => c.PrimaryKey).Select(c => c.Name).ToHashSet();
        var locator = key.ToHashSet();
        var full = key.Count == 0;
        if (locator.Count != key.Count || !locator.IsSubsetOf(types.Keys) ||
            (full ? primary.Count > 0 : !primary.SetEquals(locator) &&
             !details.Indexes.Any(i => i.Unique && !i.Incomplete && i.Key != "primary" && locator.SetEquals(i.Columns))))
            throw new StructuredError("INVALID_EDIT", "The primary or unique key changed. Rerun the SELECT.");

        if ((full ? types.Keys.AsEnumerable() : locator).Any(name => !MatchableType(types[name])))
            throw new StructuredError("INVALID_EDIT", "The row locator contains an unsupported type. Rerun the SELECT.");

        foreach (var edit in edits)
        {
            if (full && edit.Kind != "update")
                throw new StructuredError("INVALID_EDIT", "Full-row matching only supports cell updates.");
            var values = edit.Values ?? [];
            if (values.Select(v => v.Column).Distinct().Count() != values.Count ||
                values.Any(v => !types.ContainsKey(v.Column) || !ValidValue(v.Value)))
                throw new StructuredError("INVALID_EDIT", "Invalid result values.");
            if (edit.Kind == "insert") continue;

            var fields = edit.Key ?? [];
            var names = fields.Select(k => k.Column).ToHashSet();
            if (fields.Count == 0 || names.Count != fields.Count || !names.IsSubsetOf(types.Keys) ||
                (full ? !names.SetEquals(types.Keys) : !locator.IsSubsetOf(names)) ||
                fields.Any(k => !ValidValue(k.Value) || (k.Value == null && locator.Contains(k.Column))) ||
                values.Any(v => !names.Contains(v.Column) || locator.Contains(v.Column) || primary.Contains(v.Column)))
                throw new StructuredError("INVALID_EDIT", "A complete row locator and original values are required.");

            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            var columns = string.Join(", ", fields.Select(k => SqlDialect.QuoteIdent(k.Column, Driver)));
            var predicate = EditPredicate(cmd, fields, types, 0);
            cmd.CommandText = $"SELECT {columns} FROM {qualified} WHERE {predicate}" + (mysql ? " FOR UPDATE" : "");
            using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (!await reader.ReadAsync(ct).ConfigureAwait(false))
                throw new StructuredError("STALE_ROW", "Row changed or disappeared (changed 0 rows). Rerun the SELECT.");
            for (var i = 0; i < fields.Count; i++)
            {
                var raw = reader.GetValue(i);
                var current = raw is DBNull ? null : FormatCellValue(raw);
                if (raw is byte[] || current != fields[i].Value)
                    throw new StructuredError("STALE_ROW", "Original values no longer match exactly. Rerun the SELECT.");
            }
            if (await reader.ReadAsync(ct).ConfigureAwait(false))
                throw new StructuredError("AMBIGUOUS_ROW", "Multiple rows match the original values. Nothing was saved.");
        }

        var count = await ExecuteEditsAsync(conn, tx, schema, table, details, edits, ct).ConfigureAwait(false);
        await tx.CommitAsync(ct).ConfigureAwait(false);
        return count;
    }

    private bool MatchableType(string type) =>
        Regex.IsMatch(type, @"^(tinyint|smallint|int|integer|bigint|serial|smallserial|bigserial|number|numeric|decimal|varchar2?|nvarchar2?|char|nchar|text|uuid)\b",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant) && !type.Contains("unsigned zerofill", StringComparison.OrdinalIgnoreCase) ||
        Driver == "mysql" && Regex.IsMatch(type, @"^(mediumint|tinytext|mediumtext|longtext|date|datetime|timestamp|year)\b",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static bool ValidValue(string? value) => value == null || (value.Length <= 65_536 && !value.Contains('\0'));
}
