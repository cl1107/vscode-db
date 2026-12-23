namespace VsCodeDb.Server.Providers;

using System.Data.Common;
using Npgsql;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Sql;

public sealed class PostgresProvider : DbProviderBase
{
    public override string Driver => "postgres";
    public override bool SupportsEnforcedReadOnly => true;

    public override async Task<DbConnection> OpenConnectionAsync(ConnectionContext ctx, CancellationToken ct)
    {
        var src = ctx.Source;
        var builder = new NpgsqlConnectionStringBuilder
        {
            Host = ctx.Host,
            Port = ctx.Port > 0 ? ctx.Port : 5432,
            Database = string.IsNullOrWhiteSpace(ctx.DatabaseOverride) ? (src.Database ?? "postgres") : ctx.DatabaseOverride,
            Username = src.User ?? "",
            Password = ctx.Password ?? "",
            SslMode = src.Ssl == "verifyFull" ? SslMode.VerifyFull : SslMode.Prefer,
            Pooling = false,
            Timeout = 15,
            CommandTimeout = 120
        };

        var conn = new NpgsqlConnection(builder.ToString());
        await conn.OpenAsync(ct).ConfigureAwait(false);

        if (ctx.ReadOnlyConnection)
        {
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "SET default_transaction_read_only = on;";
            await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        return conn;
    }

    public override async Task<string> GetVersionAsync(DbConnection conn, CancellationToken ct)
    {
        return await QueryScalarStringAsync(conn, "SELECT version();", ct).ConfigureAwait(false) ?? "PostgreSQL";
    }

    public override async Task<DatabasesResult> GetDatabasesAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        var current = await QueryScalarStringAsync(conn, "SELECT current_database();", ct).ConfigureAwait(false) ?? source.Database ?? "";
        var rows = await QueryRowsAsync(conn,
            "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname;", ct).ConfigureAwait(false);
        return new DatabasesResult
        {
            Current = current,
            Names = rows.Select(r => r.GetValueOrDefault("datname") ?? "").Where(n => !string.IsNullOrEmpty(n)).ToList()
        };
    }

    public override async Task<List<string>> GetSchemasAsync(DbConnection conn, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT schema_name
            FROM information_schema.schemata
            WHERE schema_name NOT LIKE 'pg_temp_%'
              AND schema_name NOT LIKE 'pg_toast_temp_%'
              AND schema_name NOT IN ('pg_toast')
            ORDER BY CASE WHEN schema_name = 'public' THEN 0 ELSE 1 END, schema_name;
            """, ct).ConfigureAwait(false);
        return rows.Select(r => r.GetValueOrDefault("schema_name") ?? "").Where(n => !string.IsNullOrEmpty(n)).ToList();
    }

    public override async Task<List<TableSummary>> GetTablesAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var rows = await QueryRowsAsync(conn,
            """
            SELECT c.relname AS name,
                   CASE c.relkind
                     WHEN 'v' THEN 'view'
                     WHEN 'm' THEN 'materialized view'
                     ELSE 'table'
                   END AS kind
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = @schema
              AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
            ORDER BY c.relname;
            """, ct, ("@schema", schema)).ConfigureAwait(false);

        return rows.Select(r => new TableSummary
        {
            Name = r.GetValueOrDefault("name") ?? "",
            Kind = r.GetValueOrDefault("kind") ?? "table"
        }).ToList();
    }

    public override async Task<TableDetails> GetTableDetailsAsync(DbConnection conn, string schema, string table, CancellationToken ct)
    {
        var major = ((NpgsqlConnection)conn).PostgreSqlVersion.Major;
        var sets = await QueryMultiResultRowsAsync(conn, null,
            $"""
            SELECT pg_catalog.obj_description(c.oid, 'pg_class') AS comment
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = @schema AND c.relname = @table;

            SELECT a.attname AS name,
                   pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                   NOT a.attnotnull AS nullable,
                   pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS col_default,
                   {(major >= 10 ? "a.attidentity" : "''")} AS identity_kind,
                   {(major >= 12 ? "a.attgenerated" : "''")} AS generated_kind,
                   EXISTS (
                     SELECT 1 FROM pg_catalog.pg_index i
                     WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
                   ) AS primary_key,
                   pg_catalog.col_description(c.oid, a.attnum) AS comment
            FROM pg_catalog.pg_attribute a
            JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
            WHERE n.nspname = @schema AND c.relname = @table
              AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY a.attnum;

            SELECT ic.relname AS name,
                   i.indisunique AS is_unique,
                   i.indisprimary AS is_primary,
                   con.contype AS con_type,
                   array_to_json(ARRAY(
                     SELECT COALESCE(a.attname::text, pg_catalog.pg_get_indexdef(i.indexrelid, k + 1, true))
                     FROM generate_subscripts(i.indkey, 1) AS k
                     LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[k]
                     WHERE k < {(major >= 11 ? "i.indnkeyatts" : "i.indnatts")}
                     ORDER BY k
                   ))::text AS cols
            FROM pg_catalog.pg_index i
            JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
            LEFT JOIN pg_catalog.pg_constraint con ON con.conindid = i.indexrelid
            WHERE n.nspname = @schema AND c.relname = @table
            ORDER BY i.indisprimary DESC, ic.relname;

            SELECT con.conname AS name,
                   ns2.nspname AS ref_schema,
                   c2.relname AS ref_table,
                   a1.attname AS col_name,
                   a2.attname AS ref_col_name,
                   ord.n AS pos
            FROM pg_catalog.pg_constraint con
            JOIN pg_catalog.pg_class c1 ON c1.oid = con.conrelid
            JOIN pg_catalog.pg_namespace ns1 ON ns1.oid = c1.relnamespace
            JOIN pg_catalog.pg_class c2 ON c2.oid = con.confrelid
            JOIN pg_catalog.pg_namespace ns2 ON ns2.oid = c2.relnamespace
            JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS ord(att1, att2, n) ON true
            JOIN pg_catalog.pg_attribute a1 ON a1.attrelid = c1.oid AND a1.attnum = ord.att1
            JOIN pg_catalog.pg_attribute a2 ON a2.attrelid = c2.oid AND a2.attnum = ord.att2
            WHERE con.contype = 'f' AND ns1.nspname = @schema AND c1.relname = @table
            ORDER BY con.conname, ord.n;

            SELECT trigger_name AS name, action_timing AS timing, string_agg(event_manipulation, ', ') AS events
            FROM information_schema.triggers
            WHERE event_object_schema = @schema AND event_object_table = @table
            GROUP BY trigger_name, action_timing
            ORDER BY trigger_name;
            """, ct, ("@schema", schema), ("@table", table)).ConfigureAwait(false);

        var commentRows = sets.Count > 0 ? sets[0] : [];
        var colRows = sets.Count > 1 ? sets[1] : [];
        var idxRows = sets.Count > 2 ? sets[2] : [];
        var fkRows = sets.Count > 3 ? sets[3] : [];
        var trigRows = sets.Count > 4 ? sets[4] : [];

        var tableComment = commentRows.FirstOrDefault()?.GetValueOrDefault("comment");

        var columns = colRows.Select(r => new DetailColumn
        {
            Name = r.GetValueOrDefault("name") ?? "",
            DataType = r.GetValueOrDefault("data_type") ?? "",
            Nullable = r.GetValueOrDefault("nullable") == "true",
            Generated = r["identity_kind"] is "a" or "d" || r["generated_kind"] is "s" or "v",
            GenerationSql = r["identity_kind"] switch
            {
                "a" => "GENERATED ALWAYS AS IDENTITY",
                "d" => "GENERATED BY DEFAULT AS IDENTITY",
                _ when r["generated_kind"] is "s" or "v" =>
                    $"GENERATED ALWAYS AS ({r["col_default"]}) {(r["generated_kind"] == "v" ? "VIRTUAL" : "STORED")}",
                _ => null
            },
            Default = r["generated_kind"] is "s" or "v" ? null : r.GetValueOrDefault("col_default"),
            PrimaryKey = r.GetValueOrDefault("primary_key") == "true",
            Comment = r.GetValueOrDefault("comment")
        }).ToList();

        var indexes = idxRows.Select(r =>
        {
            var isPrimary = r.GetValueOrDefault("is_primary") == "true";
            var isUnique = r.GetValueOrDefault("is_unique") == "true";
            var conType = r.GetValueOrDefault("con_type");
            var cols = System.Text.Json.JsonSerializer.Deserialize<List<string>>(r["cols"]!) ?? [];
            return new DetailIndex
            {
                Name = r.GetValueOrDefault("name") ?? "",
                Unique = isUnique,
                Columns = cols,
                Key = isPrimary ? "primary" : conType == "u" ? "unique" : null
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
                RefColumns = g.Select(r => r.GetValueOrDefault("ref_col_name") ?? "").ToList()
            }).ToList();

        var triggers = trigRows.Select(r => new TriggerMeta
        {
            Name = r.GetValueOrDefault("name") ?? "",
            Timing = r.GetValueOrDefault("timing") ?? "",
            Events = r.GetValueOrDefault("events") ?? ""
        }).ToList();

        return new TableDetails
        {
            Comment = tableComment,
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
            SELECT grantee, grantor, privilege_type, is_grantable
            FROM information_schema.role_table_grants
            WHERE table_schema = @schema AND table_name = @table
            ORDER BY grantee, privilege_type;
            """, ct, ("@schema", schema), ("@table", table)).ConfigureAwait(false);

        return rows.Select(r => new GrantMeta
        {
            Grantee = r.GetValueOrDefault("grantee") ?? "",
            Grantor = r.GetValueOrDefault("grantor"),
            Privilege = r.GetValueOrDefault("privilege_type") ?? "",
            Grantable = string.Equals(r.GetValueOrDefault("is_grantable"), "YES", StringComparison.OrdinalIgnoreCase)
        }).ToList();
    }

    public override async Task<SchemaObjects> GetSchemaObjectsAsync(DbConnection conn, string schema, CancellationToken ct)
    {
        var sets = await QueryMultiResultRowsAsync(conn, null,
            """
            SELECT p.proname AS name,
                   CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END AS kind,
                   pg_catalog.pg_get_function_identity_arguments(p.oid) AS args,
                   CASE WHEN p.prokind = 'p' THEN '' ELSE pg_catalog.pg_get_function_result(p.oid) END AS returns
            FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = @schema
            ORDER BY p.proname;

            SELECT sequence_name AS name, data_type
            FROM information_schema.sequences
            WHERE sequence_schema = @schema
            ORDER BY sequence_name;
            """, ct, ("@schema", schema)).ConfigureAwait(false);

        var routineRows = sets.Count > 0 ? sets[0] : [];
        var seqRows = sets.Count > 1 ? sets[1] : [];

        return new SchemaObjects
        {
            Routines = routineRows.Select(r => new RoutineMeta
            {
                Name = r.GetValueOrDefault("name") ?? "",
                Kind = r.GetValueOrDefault("kind") ?? "function",
                Arguments = r.GetValueOrDefault("args") ?? "",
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
        // Check if it's a view or materialized view first
        var viewDef = await QueryRowsAsync(conn,
            "SELECT c.relkind::text AS kind, pg_catalog.pg_get_viewdef(c.oid, true) AS def FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = @schema AND c.relname = @table AND c.relkind IN ('v', 'm');",
            ct, ("@schema", schema), ("@table", table)).ConfigureAwait(false);
        if (viewDef.FirstOrDefault() is { } vrow && vrow.GetValueOrDefault("def") is string vdef && !string.IsNullOrWhiteSpace(vdef))
        {
            var create = vrow.GetValueOrDefault("kind") == "m" ? "CREATE MATERIALIZED VIEW" : "CREATE OR REPLACE VIEW";
            return $"{create} {SqlDialect.QualifyTable(schema, table, Driver)} AS\n{vdef}";
        }

        var details = await GetTableDetailsAsync(conn, schema, table, ct).ConfigureAwait(false);
        var lines = details.Columns.Select(c =>
        {
            var def = c.GenerationSql != null ? $" {c.GenerationSql}" : c.Default is not null ? $" DEFAULT {c.Default}" : "";
            var nn = c.Nullable ? "" : " NOT NULL";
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
        if (kind is "function" or "procedure")
        {
            var rows = await QueryRowsAsync(conn,
                """
                SELECT pg_catalog.pg_get_functiondef(p.oid) AS def
                FROM pg_catalog.pg_proc p
                JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = @schema AND p.proname = @name
                LIMIT 1;
                """, ct, ("@schema", schema), ("@name", name)).ConfigureAwait(false);
            var def = rows.FirstOrDefault()?.GetValueOrDefault("def");
            if (!string.IsNullOrWhiteSpace(def)) return def;
        }
        else if (kind == "trigger")
        {
            var rows = await QueryRowsAsync(conn,
                """
                SELECT pg_catalog.pg_get_triggerdef(t.oid, true) AS def
                FROM pg_catalog.pg_trigger t
                JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
                JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = @schema AND t.tgname = @name
                LIMIT 1;
                """, ct, ("@schema", schema), ("@name", name)).ConfigureAwait(false);
            var def = rows.FirstOrDefault()?.GetValueOrDefault("def");
            if (!string.IsNullOrWhiteSpace(def)) return def + ";";
        }
        else if (kind == "sequence")
        {
            var rows = await QueryRowsAsync(conn,
                """
                SELECT data_type, start_value, minimum_value, maximum_value, increment, cycle_option
                FROM information_schema.sequences
                WHERE sequence_schema = @schema AND sequence_name = @name;
                """, ct, ("@schema", schema), ("@name", name)).ConfigureAwait(false);
            var r = rows.FirstOrDefault();
            if (r is not null)
            {
                return $"CREATE SEQUENCE {SqlDialect.QualifyTable(schema, name, Driver)} AS {r["data_type"]} START WITH {r["start_value"]} INCREMENT BY {r["increment"]} MINVALUE {r["minimum_value"]} MAXVALUE {r["maximum_value"]};";
            }
        }
        throw new StructuredError("DDL_UNAVAILABLE", $"DDL not available for {kind} '{schema}.{name}'.");
    }

    public override async Task<CompletionModel> GetCompletionModelAsync(DbConnection conn, DataSourceProfile source, CancellationToken ct)
    {
        const int maxColumns = DefaultMaxCompletionColumns;
        const int maxFkRows = DefaultMaxCompletionFkRows;

        var sets = await QueryMultiResultRowsAsync(conn, null,
            $"""
            SELECT current_schema() AS def_schema;

            SELECT n.nspname AS schema_name,
                   c.relname AS table_name,
                   CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' ELSE 'table' END AS table_kind,
                   a.attname AS col_name,
                   pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                   NOT a.attnotnull AS nullable,
                   a.atthasdef AS has_default,
                   EXISTS (
                     SELECT 1 FROM pg_catalog.pg_index i
                     WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
                   ) AS primary_key
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
              AND n.nspname NOT LIKE 'pg_temp_%'
              AND n.nspname NOT LIKE 'pg_toast_temp_%'
            ORDER BY CASE WHEN n.nspname = COALESCE(current_schema(), 'public') THEN 0 WHEN n.nspname = 'public' THEN 1 ELSE 2 END,
                     n.nspname, c.relname, a.attnum
            LIMIT {maxColumns + 1};

            SELECT ns1.nspname AS schema_name, c1.relname AS table_name, con.conname AS fk_name,
                   ns2.nspname AS ref_schema, c2.relname AS ref_table,
                   a1.attname AS col_name, a2.attname AS ref_col_name, ord.n AS pos
            FROM pg_catalog.pg_constraint con
            JOIN pg_catalog.pg_class c1 ON c1.oid = con.conrelid
            JOIN pg_catalog.pg_namespace ns1 ON ns1.oid = c1.relnamespace
            JOIN pg_catalog.pg_class c2 ON c2.oid = con.confrelid
            JOIN pg_catalog.pg_namespace ns2 ON ns2.oid = c2.relnamespace
            JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS ord(att1, att2, n) ON true
            JOIN pg_catalog.pg_attribute a1 ON a1.attrelid = c1.oid AND a1.attnum = ord.att1
            JOIN pg_catalog.pg_attribute a2 ON a2.attrelid = c2.oid AND a2.attnum = ord.att2
            WHERE con.contype = 'f'
              AND ns1.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
            ORDER BY CASE WHEN ns1.nspname = COALESCE(current_schema(), 'public') THEN 0 WHEN ns1.nspname = 'public' THEN 1 ELSE 2 END,
                     ns1.nspname, c1.relname, con.conname, ord.n
            LIMIT {maxFkRows + 1};
            """, ct).ConfigureAwait(false);

        var defaultSchema = sets.Count > 0 ? sets[0].FirstOrDefault()?.GetValueOrDefault("def_schema") ?? "public" : "public";
        var colRows = sets.Count > 1 ? sets[1] : [];
        var fkRows = sets.Count > 2 ? sets[2] : [];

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
                    Nullable = r.GetValueOrDefault("nullable") == "true",
                    PrimaryKey = r.GetValueOrDefault("primary_key") == "true",
                    HasDefault = r.GetValueOrDefault("has_default") == "true"
                }).ToList()
            }).ToList();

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
                RefColumns = g.Select(r => r.GetValueOrDefault("ref_col_name") ?? "").ToList()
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
        cmd.CommandText = $"SET search_path TO {SqlDialect.QuoteIdent(schema, Driver)};";
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public override async Task<DbTransaction?> BeginReadOnlyTransactionAsync(DbConnection conn, CancellationToken ct)
    {
        var tx = await conn.BeginTransactionAsync(ct).ConfigureAwait(false);
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SET TRANSACTION READ ONLY;";
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        return tx;
    }

    public override async Task<List<PlanNode>> ExplainAsync(DbConnection conn, DbTransaction? tx, string statement, string? schema, CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(schema))
        {
            await SetActiveSchemaAsync(conn, tx, schema, ct).ConfigureAwait(false);
        }
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "EXPLAIN (FORMAT JSON) " + statement;
        cmd.CommandTimeout = 60;
        var json = (await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false))?.ToString() ?? "[]";
        return ExplainParser.ParsePostgresJson(json);
    }
}
