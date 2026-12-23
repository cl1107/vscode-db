namespace VsCodeDb.Server.Sql;

public static class SqlDialect
{
    public static string QuoteIdent(string ident, string driver) => driver switch
    {
        "mysql" or "clickhouse" => "`" + ident.Replace("`", "``") + "`",
        "sqlServer" => "[" + ident.Replace("]", "]]") + "]",
        _ => "\"" + ident.Replace("\"", "\"\"") + "\""
    };

    public static string QualifyTable(string? schema, string table, string driver)
    {
        if (string.IsNullOrWhiteSpace(schema) || (driver == "sqlite" && schema == "main"))
        {
            return driver == "sqlite" && !string.IsNullOrWhiteSpace(schema)
                ? $"{QuoteIdent(schema, driver)}.{QuoteIdent(table, driver)}"
                : QuoteIdent(table, driver);
        }
        return $"{QuoteIdent(schema, driver)}.{QuoteIdent(table, driver)}";
    }

    public static string QuoteLiteral(string value, string driver)
    {
        var escaped = value.Replace("'", "''");
        if (driver is "mysql" or "clickhouse")
        {
            escaped = escaped.Replace("\\", "\\\\");
        }
        return $"'{escaped}'";
    }

    public static string BuildPagedSelect(
        string driver,
        string? schema,
        string table,
        string? filter,
        IReadOnlyList<(string Column, bool Descending)> sort,
        int offset,
        int limit,
        IReadOnlyList<string>? legacyOracleColumns = null)
    {
        var target = QualifyTable(schema, table, driver);
        var whereClause = string.IsNullOrWhiteSpace(filter) ? "" : $" WHERE {filter}";
        var orderClause = sort.Count > 0
            ? " ORDER BY " + string.Join(", ", sort.Select(s => $"{QuoteIdent(s.Column, driver)} {(s.Descending ? "DESC" : "ASC")}"))
            : "";

        var fetchCount = limit + 1; // +1 to detect hasMore without COUNT(*)

        if (driver == "oracle" && legacyOracleColumns != null)
        {
            // Oracle 11g needs an outer ROWNUM bound after sorting. Keep the row
            // number out of the editable grid, including when a table defines RN.
            var sorted = $"SELECT * FROM {target}{whereClause}{orderClause}";
            if (offset == 0) return $"SELECT * FROM ({sorted}) WHERE ROWNUM <= {fetchCount}";
            var alias = "DB_RN";
            while (legacyOracleColumns.Contains(alias)) alias += "_";
            var columns = string.Join(", ", legacyOracleColumns.Select(c => QuoteIdent(c, driver)));
            return $"SELECT {columns} FROM (SELECT q.*, ROWNUM {alias} FROM ({sorted}) q " +
                $"WHERE ROWNUM <= {(long)offset + fetchCount}) WHERE {alias} > {offset}";
        }

        return driver switch
        {
            "sqlServer" => string.IsNullOrEmpty(orderClause)
                ? $"SELECT * FROM {target}{whereClause} ORDER BY (SELECT NULL) OFFSET {offset} ROWS FETCH NEXT {fetchCount} ROWS ONLY"
                : $"SELECT * FROM {target}{whereClause}{orderClause} OFFSET {offset} ROWS FETCH NEXT {fetchCount} ROWS ONLY",
            "oracle" => $"SELECT * FROM {target}{whereClause}{orderClause} OFFSET {offset} ROWS FETCH NEXT {fetchCount} ROWS ONLY",
            _ => $"SELECT * FROM {target}{whereClause}{orderClause} LIMIT {fetchCount} OFFSET {offset}"
        };
    }

    public static bool IsMutatingStatement(string sql)
    {
        var first = ExtractLeadingKeyword(sql);
        if (string.IsNullOrEmpty(first)) return false;
        return first is "INSERT" or "UPDATE" or "DELETE" or "MERGE" or "REPLACE"
            or "CREATE" or "ALTER" or "DROP" or "TRUNCATE" or "RENAME"
            or "GRANT" or "REVOKE" or "COMMENT" or "VACUUM" or "ATTACH" or "DETACH"
            or "CALL" or "EXEC" or "EXECUTE" or "COPY" or "LOAD" or "OPTIMIZE";
    }

    public static string ExtractLeadingKeyword(string sql)
    {
        var span = sql.AsSpan();
        int i = 0;
        while (i < span.Length)
        {
            while (i < span.Length && char.IsWhiteSpace(span[i])) i++;
            if (i + 1 < span.Length && span[i] == '-' && span[i + 1] == '-')
            {
                i += 2;
                while (i < span.Length && span[i] != '\n') i++;
                continue;
            }
            if (i + 1 < span.Length && span[i] == '/' && span[i + 1] == '*')
            {
                i += 2;
                while (i + 1 < span.Length && !(span[i] == '*' && span[i + 1] == '/')) i++;
                i = Math.Min(span.Length, i + 2);
                continue;
            }
            break;
        }
        int start = i;
        while (i < span.Length && (char.IsLetter(span[i]) || span[i] == '_')) i++;
        return start < i ? span[start..i].ToString().ToUpperInvariant() : "";
    }
}
