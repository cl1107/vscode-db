namespace VsCodeDb.Server.Providers;

using System.Data.Common;
using Oracle.ManagedDataAccess.Client;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Sql;

public sealed class OracleProvider : DbProviderBase, IDiagramProvider
{
    public override string Driver => "oracle";
    public override bool SupportsEnforcedReadOnly => true;

    public override async Task<DbConnection> OpenConnectionAsync(ConnectionContext ctx, CancellationToken ct)
    {
        var src = ctx.Source;
        if (!string.IsNullOrWhiteSpace(ctx.TnsAdmin))
        {
            OracleConfiguration.TnsAdmin = ctx.TnsAdmin;
        }

        var db = (ctx.DatabaseOverride ?? src.Database ?? "").Trim();
        var dataSource = BuildDataSource(ctx.Host, ctx.Port, db);

        var builder = new OracleConnectionStringBuilder
        {
            DataSource = dataSource,
            UserID = src.User ?? "",
            Password = ctx.Password ?? "",
            Pooling = false,
            ConnectionTimeout = 15
        };

        var conn = new OracleConnection(builder.ToString());
        await conn.OpenAsync(ct).ConfigureAwait(false);
        return conn;
    }

    public static string BuildDataSource(string host, int port, string database)
    {
        var db = database.Trim();
        if (db.StartsWith("sid:", StringComparison.OrdinalIgnoreCase))
        {
            var sid = db[4..].Trim();
            if (string.IsNullOrEmpty(sid))
                throw new StructuredError("INVALID_CONFIG", "Oracle SID cannot be empty.");
            var effectiveHost = string.IsNullOrWhiteSpace(host) ? "localhost" : host.Trim();
            var effectivePort = port > 0 ? port : 1521;
            return $"(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST={effectiveHost})(PORT={effectivePort}))(CONNECT_DATA=(SID={sid})))";
        }
        if (db.StartsWith('(') || string.IsNullOrWhiteSpace(host))
        {
            return db;
        }
        var p = port > 0 ? port : 1521;
        return $"{host.Trim()}:{p}/{db}";
    }

    public override async Task<string> GetVersionAsync(DbConnection conn, CancellationToken ct)
    {
        return await QueryScalarStringAsync(conn,
            "SELECT BANNER FROM V$VERSION WHERE ROWNUM = 1", ct).ConfigureAwait(false) ?? "Oracle Database";
    }

    public override async Task<List<string>> GetSchemasAsync(DbConnection conn, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT USERNAME FROM ALL_USERS
            ORDER BY CASE WHEN USERNAME = USER THEN 0 ELSE 1 END, USERNAME
            """, ct).ConfigureAwait(false);
        return rows.Select(r => r.GetValueOrDefault("USERNAME") ?? "").Where(n => !string.IsNullOrEmpty(n)).ToList();
    }

    public override async Task<List<TableSummary>> GetTablesAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT TABLE_NAME AS NAME, 'table' AS KIND FROM ALL_TABLES WHERE OWNER = :schema
            UNION ALL
            SELECT VIEW_NAME AS NAME, 'view' AS KIND FROM ALL_VIEWS WHERE OWNER = :schema
            ORDER BY NAME
            """, ct, ("schema", schema)).ConfigureAwait(false);

        return rows.Select(r => new TableSummary
        {
            Name = r.GetValueOrDefault("NAME") ?? "",
            Kind = r.GetValueOrDefault("KIND") ?? "table"
        }).ToList();
    }

    public override async Task<TableDetails> GetTableDetailsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var commentRows = await QueryRowsAsync(conn,
            "SELECT COMMENTS FROM ALL_TAB_COMMENTS WHERE OWNER = :schema AND TABLE_NAME = :tbl",
            ct, ("schema", schema), ("tbl", table)).ConfigureAwait(false);
        var comment = commentRows.FirstOrDefault()?.GetValueOrDefault("COMMENTS");

        var details = await ReadMetadataAsync(conn, schema, [table], false, ct).ConfigureAwait(false);
        var trigRows = await QueryRowsAsync(conn,
            "SELECT TRIGGER_NAME, TRIGGER_TYPE, TRIGGERING_EVENT FROM ALL_TRIGGERS WHERE TABLE_OWNER = :schema AND TABLE_NAME = :tbl ORDER BY TRIGGER_NAME",
            ct, ("schema", schema), ("tbl", table)).ConfigureAwait(false);

        var triggers = trigRows.Select(r => new TriggerMeta
        {
            Name = r.GetValueOrDefault("TRIGGER_NAME") ?? "",
            Timing = r.GetValueOrDefault("TRIGGER_TYPE") ?? "",
            Events = r.GetValueOrDefault("TRIGGERING_EVENT") ?? ""
        }).ToList();

        return details[0] with { Comment = comment, Triggers = triggers };
    }

    public Task<List<TableDetails>> GetDiagramAsync(DbConnection conn, string schema, List<string> tables, CancellationToken ct)
        => ReadMetadataAsync(conn, schema, tables, true, ct);

    private static async Task<List<TableDetails>> ReadMetadataAsync(
        DbConnection conn, string schema, List<string> tables, bool diagram, CancellationToken ct)
    {
        // Only generated bind names enter the SQL. Oracle binds parameters in occurrence order.
        var placeholders = string.Join(", ", tables.Select((_, i) => $":t{i}"));
        var parameters = new (string, object?)[tables.Count + 1];
        parameters[0] = ("schema", schema);
        for (var i = 0; i < tables.Count; i++) parameters[i + 1] = ($"t{i}", tables[i]);

        var pkRows = await QueryRowsAsync(conn,
            $"""
            SELECT c.TABLE_NAME, cc.COLUMN_NAME
            FROM ALL_CONSTRAINTS c
            JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = c.OWNER AND cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
            WHERE c.OWNER = :schema AND c.TABLE_NAME IN ({placeholders}) AND c.CONSTRAINT_TYPE = 'P'
            ORDER BY cc.POSITION
            """, ct, parameters).ConfigureAwait(false);

        // IDENTITY_COLUMN was introduced in 12c. Virtual columns are exposed by ALL_TAB_COLS on 11g.
        var identity = !diagram && int.TryParse(conn.ServerVersion.Split('.')[0], out var major) && major >= 12
            ? ", c.IDENTITY_COLUMN" : "";
        var colRows = await QueryColumnRowsAsync(conn,
            $"""
            SELECT c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.DATA_LENGTH, c.DATA_PRECISION, c.DATA_SCALE,
                   c.NULLABLE{(diagram ? "" : ", c.DATA_DEFAULT, c.VIRTUAL_COLUMN, m.COMMENTS")}{identity}
            FROM ALL_TAB_COLS c
            {(diagram ? "" : "LEFT JOIN ALL_COL_COMMENTS m ON m.OWNER = c.OWNER AND m.TABLE_NAME = c.TABLE_NAME AND m.COLUMN_NAME = c.COLUMN_NAME")}
            WHERE c.OWNER = :schema AND c.TABLE_NAME IN ({placeholders}) AND c.HIDDEN_COLUMN = 'NO'
            ORDER BY c.COLUMN_ID
            """, ct, parameters).ConfigureAwait(false);

        var idxRows = await QueryRowsAsync(conn,
            $"""
            SELECT i.TABLE_NAME, i.INDEX_NAME, i.UNIQUENESS, ic.COLUMN_NAME, ic.COLUMN_POSITION, c.CONSTRAINT_TYPE
            FROM ALL_INDEXES i
            JOIN ALL_IND_COLUMNS ic ON ic.INDEX_OWNER = i.OWNER AND ic.INDEX_NAME = i.INDEX_NAME
            LEFT JOIN ALL_CONSTRAINTS c ON c.OWNER = i.TABLE_OWNER AND c.TABLE_NAME = i.TABLE_NAME AND c.INDEX_NAME = i.INDEX_NAME AND c.CONSTRAINT_TYPE IN ('P','U')
            WHERE i.TABLE_OWNER = :schema AND i.TABLE_NAME IN ({placeholders})
            ORDER BY i.INDEX_NAME, ic.COLUMN_POSITION
            """, ct, parameters).ConfigureAwait(false);

        var fkRows = await QueryRowsAsync(conn,
            $"""
            SELECT c.TABLE_NAME, c.CONSTRAINT_NAME, cc.COLUMN_NAME, rc.OWNER AS REF_OWNER, rc.TABLE_NAME AS REF_TABLE, rcc.COLUMN_NAME AS REF_COL, cc.POSITION
            FROM ALL_CONSTRAINTS c
            JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = c.OWNER AND cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
            JOIN ALL_CONSTRAINTS rc ON rc.OWNER = c.R_OWNER AND rc.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME
            JOIN ALL_CONS_COLUMNS rcc ON rcc.OWNER = rc.OWNER AND rcc.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND rcc.POSITION = cc.POSITION
            WHERE c.OWNER = :schema AND c.TABLE_NAME IN ({placeholders}) AND c.CONSTRAINT_TYPE = 'R'
            ORDER BY c.CONSTRAINT_NAME, cc.POSITION
            """, ct, parameters).ConfigureAwait(false);

        static string TableName(Dictionary<string, string?> row) => row["TABLE_NAME"]!;
        var primary = pkRows.ToLookup(TableName);
        var columns = colRows.ToLookup(TableName);
        var indexes = idxRows.ToLookup(TableName);
        var references = fkRows.ToLookup(TableName);
        return tables.Select(table => BuildDetails(schema, table, primary[table], columns[table],
            indexes[table], references[table])).ToList();
    }

    private static TableDetails BuildDetails(string schema, string table,
        IEnumerable<Dictionary<string, string?>> pkRows, IEnumerable<Dictionary<string, string?>> colRows,
        IEnumerable<Dictionary<string, string?>> idxRows, IEnumerable<Dictionary<string, string?>> fkRows)
    {
        var pkCols = pkRows.Select(r => r.GetValueOrDefault("COLUMN_NAME") ?? "")
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var columns = colRows.Select(r =>
        {
            var name = r.GetValueOrDefault("COLUMN_NAME") ?? "";
            var dt = r.GetValueOrDefault("DATA_TYPE") ?? "";
            var prec = r.GetValueOrDefault("DATA_PRECISION");
            var scale = r.GetValueOrDefault("DATA_SCALE");
            var len = r.GetValueOrDefault("DATA_LENGTH");
            var fullType = dt;
            if (dt == "NUMBER" && !string.IsNullOrEmpty(prec))
            {
                fullType = !string.IsNullOrEmpty(scale) && scale != "0" ? $"NUMBER({prec},{scale})" : $"NUMBER({prec})";
            }
            else if (dt is "VARCHAR2" or "NVARCHAR2" or "CHAR" or "NCHAR" && !string.IsNullOrEmpty(len))
            {
                fullType = $"{dt}({len})";
            }

            var isVirtual = r.GetValueOrDefault("VIRTUAL_COLUMN") == "YES";
            var isIdentity = r.GetValueOrDefault("IDENTITY_COLUMN") == "YES";
            var colDefault = r.GetValueOrDefault("DATA_DEFAULT")?.Trim();
            if (isVirtual || string.IsNullOrEmpty(colDefault)) colDefault = null;

            return new DetailColumn
            {
                Name = name,
                DataType = fullType,
                Nullable = string.Equals(r.GetValueOrDefault("NULLABLE"), "Y", StringComparison.OrdinalIgnoreCase),
                Generated = isVirtual || isIdentity,
                Default = colDefault,
                PrimaryKey = pkCols.Contains(name),
                Comment = r.GetValueOrDefault("COMMENTS")
            };
        }).ToList();

        var indexes = idxRows
            .GroupBy(r => r.GetValueOrDefault("INDEX_NAME") ?? "")
            .Select(g =>
            {
                var first = g.First();
                var conType = first.GetValueOrDefault("CONSTRAINT_TYPE");
                return new DetailIndex
                {
                    Name = g.Key,
                    Unique = string.Equals(first.GetValueOrDefault("UNIQUENESS"), "UNIQUE", StringComparison.OrdinalIgnoreCase),
                    Columns = g.Select(r => r.GetValueOrDefault("COLUMN_NAME") ?? "").ToList(),
                    Key = conType == "P" ? "primary" : conType == "U" ? "unique" : null
                };
            }).ToList();

        var foreignKeys = fkRows
            .GroupBy(r => r.GetValueOrDefault("CONSTRAINT_NAME") ?? "")
            .Select(g => new ForeignKeyMeta
            {
                Schema = schema,
                Table = table,
                Columns = g.Select(r => r.GetValueOrDefault("COLUMN_NAME") ?? "").ToList(),
                RefSchema = g.First().GetValueOrDefault("REF_OWNER") ?? "",
                RefTable = g.First().GetValueOrDefault("REF_TABLE") ?? "",
                RefColumns = g.Select(r => r.GetValueOrDefault("REF_COL") ?? "").ToList()
            }).ToList();

        return new TableDetails { Columns = columns, Indexes = indexes, ForeignKeys = foreignKeys };
    }

    public override async Task<List<GrantMeta>> GetTableGrantsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            "SELECT GRANTEE, GRANTOR, PRIVILEGE, GRANTABLE FROM ALL_TAB_PRIVS WHERE TABLE_SCHEMA = :schema AND TABLE_NAME = :tbl ORDER BY GRANTEE, PRIVILEGE",
            ct, ("schema", schema), ("tbl", table)).ConfigureAwait(false);

        return rows.Select(r => new GrantMeta
        {
            Grantee = r.GetValueOrDefault("GRANTEE") ?? "",
            Grantor = r.GetValueOrDefault("GRANTOR"),
            Privilege = r.GetValueOrDefault("PRIVILEGE") ?? "",
            Grantable = string.Equals(r.GetValueOrDefault("GRANTABLE"), "YES", StringComparison.OrdinalIgnoreCase)
        }).ToList();
    }

    public override async Task<SchemaObjects> GetSchemaObjectsAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var objRows = await QueryRowsAsync(conn,
            """
            SELECT OBJECT_NAME, OBJECT_TYPE
            FROM ALL_OBJECTS
            WHERE OWNER = :schema AND OBJECT_TYPE IN ('PROCEDURE', 'FUNCTION', 'PACKAGE', 'SEQUENCE')
            ORDER BY OBJECT_NAME
            """, ct, ("schema", schema)).ConfigureAwait(false);

        var routines = new List<RoutineMeta>();
        var packages = new List<NamedObjectMeta>();
        var sequences = new List<NamedObjectMeta>();

        foreach (var r in objRows)
        {
            var name = r.GetValueOrDefault("OBJECT_NAME") ?? "";
            var type = r.GetValueOrDefault("OBJECT_TYPE") ?? "";
            if (type is "PROCEDURE" or "FUNCTION")
            {
                routines.Add(new RoutineMeta { Name = name, Kind = type.ToLowerInvariant() });
            }
            else if (type == "PACKAGE")
            {
                packages.Add(new NamedObjectMeta { Name = name });
            }
            else if (type == "SEQUENCE")
            {
                sequences.Add(new NamedObjectMeta { Name = name, DataType = "NUMBER" });
            }
        }

        return new SchemaObjects { Routines = routines, Packages = packages, Sequences = sequences };
    }

    public override async Task<string> GetTableDdlAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT OBJECT_TYPE
            FROM ALL_OBJECTS
            WHERE OWNER = :schema AND OBJECT_NAME = :tbl AND OBJECT_TYPE IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW')
            ORDER BY CASE OBJECT_TYPE WHEN 'MATERIALIZED VIEW' THEN 0 WHEN 'VIEW' THEN 1 ELSE 2 END
            """, ct, ("schema", schema), ("tbl", table)).ConfigureAwait(false);
        var kind = rows.FirstOrDefault()?.GetValueOrDefault("OBJECT_TYPE") switch
        {
            "VIEW" => "VIEW",
            "MATERIALIZED VIEW" => "MATERIALIZED_VIEW",
            _ => "TABLE"
        };
        return await ReadDdlAsync(conn, kind, schema, table, ct).ConfigureAwait(false);
    }

    // ALL_TAB_COLS.DATA_DEFAULT is an Oracle LONG column, which returns empty unless InitialLONGFetchSize != 0.
    private static async Task<List<Dictionary<string, string?>>> QueryColumnRowsAsync(
        DbConnection conn, string sql, CancellationToken ct, params (string Name, object? Value)[] parameters)
    {
        using var cmd = ((OracleConnection)conn).CreateCommand();
        cmd.CommandText = sql;
        cmd.CommandTimeout = 60;
        cmd.InitialLONGFetchSize = -1;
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

    public override Task<string> GetObjectDdlAsync(DbConnection conn, string schema, string kind, string name, CancellationToken ct)
    {
        var oracleKind = kind.ToUpperInvariant() switch
        {
            "PROCEDURE" => "PROCEDURE",
            "FUNCTION" => "FUNCTION",
            "PACKAGE" => "PACKAGE",
            "SEQUENCE" => "SEQUENCE",
            "TRIGGER" => "TRIGGER",
            _ => throw new StructuredError("DDL_UNAVAILABLE", $"Unsupported Oracle object kind '{kind}'.")
        };

        return ReadDdlAsync(conn, oracleKind, schema, name, ct);
    }

    private static async Task<string> ReadDdlAsync(DbConnection conn, string kind, string schema, string name, CancellationToken ct)
    {
        using var cmd = ((OracleConnection)conn).CreateCommand();
        cmd.CommandText = "SELECT DBMS_METADATA.GET_DDL(:kind, :name, :schema) FROM DUAL";
        cmd.CommandTimeout = 60;
        cmd.BindByName = true;
        cmd.Parameters.Add("kind", OracleDbType.Varchar2).Value = kind;
        cmd.Parameters.Add("name", OracleDbType.Varchar2).Value = name;
        cmd.Parameters.Add("schema", OracleDbType.Varchar2).Value = schema;
        // GET_DDL returns one CLOB that we always consume in full.
        cmd.InitialLOBFetchSize = -1;
        using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        if (await reader.ReadAsync(ct).ConfigureAwait(false) && !reader.IsDBNull(0))
        {
            var ddl = reader.GetString(0).Trim();
            if (ddl.Length > 0) return ddl;
        }
        throw new StructuredError("DDL_UNAVAILABLE", $"DDL not available for {kind} '{schema}.{name}'.");
    }

    public override async Task<CompletionModel> GetCompletionModelAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        const int maxColumns = DefaultMaxCompletionColumns;
        const int maxFkRows = DefaultMaxCompletionFkRows;
        var defaultSchema = await QueryScalarStringAsync(conn, "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL", ct).ConfigureAwait(false)
            ?? (source.User ?? "").ToUpperInvariant();

        // Bulk query prioritizing the active schema (USER) and avoiding slow N+1 ALL_* per-table roundtrips.
        // Uses DEFAULT_LENGTH instead of DATA_DEFAULT (LONG) to avoid ORA-00997 in ordered inline views.
        var pkRows = await QueryRowsAsync(conn,
            """
            SELECT c.OWNER, c.TABLE_NAME, cc.COLUMN_NAME
            FROM ALL_CONSTRAINTS c
            JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = c.OWNER AND cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
            WHERE c.CONSTRAINT_TYPE = 'P' AND c.OWNER = :defSchema
            """, ct, ("defSchema", defaultSchema)).ConfigureAwait(false);
        var pkSet = pkRows
            .Select(r => $"{r.GetValueOrDefault("OWNER")}.{r.GetValueOrDefault("TABLE_NAME")}.{r.GetValueOrDefault("COLUMN_NAME")}")
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        var colRows = await QueryRowsAsync(conn,
            $"""
            SELECT * FROM (
              SELECT c.OWNER, c.TABLE_NAME,
                     CASE WHEN v.VIEW_NAME IS NOT NULL THEN 'view' ELSE 'table' END AS TABLE_KIND,
                     c.COLUMN_NAME, c.DATA_TYPE, c.NULLABLE,
                     CASE WHEN c.DEFAULT_LENGTH IS NOT NULL AND c.DEFAULT_LENGTH > 0 THEN 1 ELSE 0 END AS HAS_DEFAULT
              FROM ALL_TAB_COLUMNS c
              LEFT JOIN ALL_VIEWS v ON v.OWNER = c.OWNER AND v.VIEW_NAME = c.TABLE_NAME
              WHERE c.OWNER NOT IN ('SYS','SYSTEM','XDB','MDSYS','CTXSYS','ORDSYS','WMSYS','OUTLN','DBSNMP','APPQOSSYS','GSMADMIN_INTERNAL','LBACSYS','OJVMSYS','AUDSYS')
              ORDER BY CASE WHEN c.OWNER = :defSchema THEN 0 ELSE 1 END, c.OWNER, c.TABLE_NAME, c.COLUMN_ID
            ) WHERE ROWNUM <= {maxColumns + 1}
            """, ct, ("defSchema", defaultSchema)).ConfigureAwait(false);

        bool truncated = TrimOverflowColumns(colRows, maxColumns, r => (r.GetValueOrDefault("OWNER") ?? "", r.GetValueOrDefault("TABLE_NAME") ?? ""));

        var tables = colRows
            .GroupBy(r => (Schema: r.GetValueOrDefault("OWNER") ?? "", Name: r.GetValueOrDefault("TABLE_NAME") ?? "", Kind: r.GetValueOrDefault("TABLE_KIND") ?? "table"))
            .Select(g => new CompletionTable
            {
                Schema = g.Key.Schema,
                Name = g.Key.Name,
                Kind = g.Key.Kind,
                Columns = g.Select(r =>
                {
                    var colName = r.GetValueOrDefault("COLUMN_NAME") ?? "";
                    return new CompletionColumn
                    {
                        Name = colName,
                        DataType = r.GetValueOrDefault("DATA_TYPE") ?? "",
                        Nullable = string.Equals(r.GetValueOrDefault("NULLABLE"), "Y", StringComparison.OrdinalIgnoreCase),
                        PrimaryKey = pkSet.Contains($"{g.Key.Schema}.{g.Key.Name}.{colName}"),
                        HasDefault = r.GetValueOrDefault("HAS_DEFAULT") is "1" or "true"
                    };
                }).ToList()
            }).ToList();

        var fkRows = await QueryRowsAsync(conn,
            $"""
            SELECT * FROM (
              SELECT c.OWNER, c.TABLE_NAME, c.CONSTRAINT_NAME, cc.COLUMN_NAME,
                     rc.OWNER AS REF_OWNER, rc.TABLE_NAME AS REF_TABLE, rcc.COLUMN_NAME AS REF_COL, cc.POSITION
              FROM ALL_CONSTRAINTS c
              JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = c.OWNER AND cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
              JOIN ALL_CONSTRAINTS rc ON rc.OWNER = c.R_OWNER AND rc.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME
              JOIN ALL_CONS_COLUMNS rcc ON rcc.OWNER = rc.OWNER AND rcc.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND rcc.POSITION = cc.POSITION
              WHERE c.CONSTRAINT_TYPE = 'R' AND c.OWNER = :defSchema
              ORDER BY c.OWNER, c.TABLE_NAME, c.CONSTRAINT_NAME, cc.POSITION
            ) WHERE ROWNUM <= {maxFkRows + 1}
            """, ct, ("defSchema", defaultSchema)).ConfigureAwait(false);

        if (TrimOverflowForeignKeys(fkRows, maxFkRows, r => (r.GetValueOrDefault("OWNER") ?? "", r.GetValueOrDefault("TABLE_NAME") ?? "", r.GetValueOrDefault("CONSTRAINT_NAME") ?? "")))
        {
            truncated = true;
        }

        var foreignKeys = fkRows
            .GroupBy(r => (Schema: r.GetValueOrDefault("OWNER") ?? "", Table: r.GetValueOrDefault("TABLE_NAME") ?? "", Name: r.GetValueOrDefault("CONSTRAINT_NAME") ?? ""))
            .Select(g => new ForeignKeyMeta
            {
                Schema = g.Key.Schema,
                Table = g.Key.Table,
                Columns = g.Select(r => r.GetValueOrDefault("COLUMN_NAME") ?? "").ToList(),
                RefSchema = g.First().GetValueOrDefault("REF_OWNER") ?? "",
                RefTable = g.First().GetValueOrDefault("REF_TABLE") ?? "",
                RefColumns = g.Select(r => r.GetValueOrDefault("REF_COL") ?? "").ToList()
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
        cmd.CommandText = $"ALTER SESSION SET CURRENT_SCHEMA = {SqlDialect.QuoteIdent(schema, Driver)}";
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public override async Task<DbTransaction?> BeginReadOnlyTransactionAsync(DbConnection conn, CancellationToken ct)
    {
        var tx = await conn.BeginTransactionAsync(ct).ConfigureAwait(false);
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SET TRANSACTION READ ONLY";
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        return tx;
    }

    public override async Task<List<PlanNode>> ExplainAsync(DbConnection conn, DbTransaction? tx, string statement, string? schema, CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(schema))
        {
            await SetActiveSchemaAsync(conn, tx, schema, ct).ConfigureAwait(false);
        }
        var stmtId = "VSCDB_" + Guid.NewGuid().ToString("N")[..12];
        using (var exp = conn.CreateCommand())
        {
            exp.Transaction = tx;
            exp.CommandText = $"EXPLAIN PLAN SET STATEMENT_ID = '{stmtId}' FOR {statement}";
            await exp.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        var rows = await QueryRowsAsync(conn,
            "SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY('PLAN_TABLE', :sid, 'TYPICAL'))",
            ct, ("sid", stmtId)).ConfigureAwait(false);
        return ExplainParser.ParsePlainLines(rows.Select(r => r.GetValueOrDefault("PLAN_TABLE_OUTPUT") ?? ""), "Oracle Plan");
    }
}
