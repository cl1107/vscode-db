namespace VsCodeDb.Server.Protocol;

using System.Text.Json;
using VsCodeDb.Server.Providers;
using VsCodeDb.Server.Session;
using VsCodeDb.Server.Sql;
using VsCodeDb.Server.Storage;
using VsCodeDb.Server.Tunnel;

/// <summary>
/// Dispatches JSON-RPC initialize and invoke commands to the storage, tunnel,
/// GUI session manager, and isolated Agent session runner.
/// </summary>
public sealed class RpcDispatcher
{
    public const int ProtocolVersion = 2;
    public const string ServerVersion = "1.0.0";

    private readonly ProfileStore _profiles;
    private readonly SecretStore _secrets;
    private readonly ProviderRegistry _providers;
    private readonly SshTunnelManager _tunnels;
    private readonly SessionManager _sessions;
    private readonly AgentSessionRunner _agent;

    public RpcDispatcher(
        ProfileStore profiles,
        SecretStore secrets,
        ProviderRegistry providers,
        SshTunnelManager tunnels,
        SessionManager sessions,
        AgentSessionRunner agent)
    {
        _profiles = profiles;
        _secrets = secrets;
        _providers = providers;
        _tunnels = tunnels;
        _sessions = sessions;
        _agent = agent;
    }

    public async Task<object?> HandleAsync(string method, JsonElement? parameters, CancellationToken ct)
    {
        if (method == "initialize")
        {
            return new
            {
                protocol = ProtocolVersion,
                version = ServerVersion,
                engine = "vscode-db-server",
                runtime = Environment.Version.ToString(),
                agentRead = _providers.Drivers.Where(d => _providers.Get(d).SupportsEnforcedReadOnly).ToArray(),
                agentWrite = _providers.Drivers.Where(d => _providers.Get(d).SupportsSingleAgentStatement).ToArray(),
                drivers = _providers.Drivers
            };
        }

        if (method == "shutdown")
        {
            return new { ok = true };
        }

        if (method != "invoke")
        {
            throw new StructuredError("METHOD_NOT_FOUND", $"Unknown RPC method '{method}'.", -32601);
        }

        var p = parameters ?? throw new StructuredError("INVALID_PARAMS", "Missing invoke parameters.", -32602);
        var cmd = RequireString(p, "cmd");
        var args = p.TryGetProperty("args", out var argsEl) && argsEl.ValueKind == JsonValueKind.Object
            ? argsEl
            : EmptyObject;

        if (cmd is "cancel_request" or "db_sources" or "db_source_folders" or "db_connected" or "db_statements" or "db_history")
            return await DispatchCommandAsync(cmd, args, ct).ConfigureAwait(false);

        var request = OptLong(args, "request");
        using var pending = _sessions.RegisterRequest(request, ct);
        try
        {
            if (cmd == "db_agent_execute") pending.CancelAfter(TimeSpan.FromSeconds(95));
            if (cmd == "db_completion") pending.CancelAfter(TimeSpan.FromSeconds(25));
            return await Task.Run(() => DispatchCommandAsync(cmd, args, pending.Token), pending.Token).ConfigureAwait(false);
        }
        finally { _sessions.UnregisterRequest(request, pending); }
    }

    private async Task<object?> DispatchCommandAsync(string cmd, JsonElement args, CancellationToken ct)
    {
        switch (cmd)
        {
            case "db_sources":
            {
                var sources = _profiles.GetSources();
                if (sources.Any(s => s.Driver == "mysql")) MySqlProvider.PrepareDriver();
                return sources;
            }

            case "db_change_source":
            {
                var id = RequireString(args, "id");
                var expected = Deserialize<DataSourceProfile>(GetProp(args, "expected"));
                var next = Deserialize<DataSourceProfile>(GetProp(args, "source"));
                if (next?.Driver == "mysql") MySqlProvider.PrepareDriver();
                _profiles.ChangeSource(id, expected, next);
                _secrets.Clear(id);
                return new { ok = true };
            }

            case "db_source_folders":
                return _profiles.GetFolders();

            case "db_save_source_folders":
            {
                var folders = Deserialize<List<SourceFolder>>(GetProp(args, "folders")) ?? [];
                _profiles.SaveFolders(folders, Deserialize<List<SourceFolder>>(GetProp(args, "expected")) ?? []);
                return new { ok = true };
            }

            case "db_test":
            {
                var source = Deserialize<DataSourceProfile>(GetProp(args, "source"))
                    ?? throw new StructuredError("INVALID_PARAMS", "Missing source profile.");
                var password = OptString(args, "password");
                var sshSecret = OptString(args, "sshSecret");
                return await _sessions.TestConnectionAsync(source, password, sshSecret, ct).ConfigureAwait(false);
            }

            case "db_test_tunnel":
            {
                var source = Deserialize<DataSourceProfile>(GetProp(args, "source"))
                    ?? throw new StructuredError("INVALID_PARAMS", "Missing source profile.");
                var sshSecret = OptString(args, "sshSecret");
                return _tunnels.TestTunnel(source, sshSecret);
            }

            case "db_trust_ssh_host":
            {
                var id = RequireString(args, "id");
                _tunnels.TrustPendingHost(id, RequireString(args, "host"), OptInt(args, "port") ?? 22, RequireString(args, "fingerprint"));
                return new { ok = true };
            }

            case "db_connect":
            {
                var id = RequireString(args, "id");
                var source = args.TryGetProperty("source", out var snapshot) ? Deserialize<DataSourceProfile>(snapshot) : null;
                await _sessions.ConnectAsync(id, ct, source, OptString(args, "password"), OptString(args, "sshSecret")).ConfigureAwait(false);
                return new { ok = true };
            }

            case "db_disconnect":
            {
                var id = RequireString(args, "id");
                var wholeSource = OptBool(args, "wholeSource") ?? true;
                await _sessions.DisconnectAsync(id, wholeSource).ConfigureAwait(false);
                return new { ok = true };
            }

            case "db_connected":
                return _sessions.ConnectedTargets();

            case "db_databases":
            {
                var id = RequireString(args, "id");
                return await _sessions.ReadCatalogAsync(id,
                    session => session.Provider.GetDatabasesAsync(session.Connection, session.Source, ct), ct).ConfigureAwait(false);
            }

            case "db_create_database":
            case "db_drop_database":
            {
                var id = RequireString(args, "id");
                var statement = RequireString(args, "statement");
                return await _sessions.RunAutoCommitAsync(id, async session =>
                {
                    if (cmd == "db_create_database")
                        await session.Provider.CreateDatabaseAsync(session.Connection, statement, ct).ConfigureAwait(false);
                    else
                        await session.Provider.DropDatabaseAsync(session.Connection, statement, ct).ConfigureAwait(false);
                    return new { ok = true };
                }, ct).ConfigureAwait(false);
            }

            case "db_schemas":
            {
                var id = RequireString(args, "id");
                return await _sessions.ReadCatalogAsync(id,
                    session => session.Provider.GetSchemasAsync(session.Connection, ct), ct).ConfigureAwait(false);
            }

            case "db_tables":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                return await _sessions.ReadCatalogAsync(id,
                    session => session.Provider.GetTablesAsync(session.Connection, schema, ct), ct).ConfigureAwait(false);
            }

            case "db_diagram":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var tables = Deserialize<List<string>>(GetProp(args, "tables"));
                if (tables is not { Count: >= 1 and <= 50 } || tables.Any(string.IsNullOrWhiteSpace))
                    throw new StructuredError("INVALID_PARAMS", "Select 1 to 50 tables.");
                return await _sessions.ReadCatalogAsync(id, session => session.Provider is IDiagramProvider provider
                    ? provider.GetDiagramAsync(session.Connection, schema, tables, ct)
                    : throw new StructuredError("UNSUPPORTED", "Batch diagram metadata is unavailable for this driver."), ct).ConfigureAwait(false);
            }

            case "db_table_details":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                return await _sessions.ReadCatalogAsync(id,
                    session => session.Provider.GetTableDetailsAsync(session.Connection, schema, table, ct), ct).ConfigureAwait(false);
            }

            case "db_table_grants":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                return await _sessions.ReadCatalogAsync(id,
                    session => session.Provider.GetTableGrantsAsync(session.Connection, schema, table, ct), ct).ConfigureAwait(false);
            }

            case "db_schema_objects":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                return await _sessions.ReadCatalogAsync(id,
                    session => session.Provider.GetSchemaObjectsAsync(session.Connection, schema, ct), ct).ConfigureAwait(false);
            }

            case "db_ddl":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                return await _sessions.ReadCatalogAsync(id,
                    session => session.Provider.GetTableDdlAsync(session.Connection, schema, table, ct), ct).ConfigureAwait(false);
            }

            case "db_object_ddl":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var kind = RequireString(args, "kind");
                var name = RequireString(args, "name");
                return await _sessions.ReadCatalogAsync(id,
                    session => session.Provider.GetObjectDdlAsync(session.Connection, schema, kind, name, ct), ct).ConfigureAwait(false);
            }

            case "db_completion":
            {
                var id = RequireString(args, "id");
                if (OptBool(args, "onlyIfConnected") == true && !_sessions.IsConnected(id))
                    return null;
                return await _sessions.ReadCatalogAsync(id,
                    session => session.Provider.GetCompletionModelAsync(session.Connection, session.Source, ct), ct).ConfigureAwait(false);
            }

            case "db_statements":
            {
                var id = RequireString(args, "id");
                var text = RequireString(args, "text");
                var from = OptInt(args, "from") ?? 0;
                var to = OptInt(args, "to") ?? text.Length;
                var driver = _profiles.FindSource(id)?.Driver ?? OptString(args, "driver") ?? "sqlite";
                return SqlSplitter.Split(text, driver, from, to);
            }

            case "db_execute":
            {
                var id = RequireString(args, "id");
                List<StatementSlice> statements;
                if (args.TryGetProperty("statements", out var stmtsEl) && stmtsEl.ValueKind == JsonValueKind.Array)
                {
                    statements = Deserialize<List<StatementSlice>>(stmtsEl) ?? [];
                }
                else
                {
                    var text = RequireString(args, "text");
                    if (text.Length > 2_000_000)
                        throw new StructuredError("BATCH_TOO_LARGE", "This SQL editor is too large (maximum 2 million characters).");
                    var from = OptInt(args, "from") ?? 0;
                    var to = OptInt(args, "to") ?? text.Length;
                    var driver = _profiles.FindSource(id)?.Driver ?? OptString(args, "driver") ?? "sqlite";
                    statements = SqlSplitter.Split(text, driver, from, to);
                    var maxStatements = Math.Clamp(OptInt(args, "maxStatements") ?? 500, 1, 5000);
                    if (statements.Count > maxStatements)
                        throw new StructuredError("BATCH_TOO_LARGE", $"Selected {statements.Count} statements (limit is {maxStatements}). Increase vscode-db.maxStatements or run in smaller batches.");
                    if (statements.Count == 0)
                        return new List<ExecutionOutcome>();
                }
                var maxRows = OptInt(args, "maxRows") ?? 200;
                if (OptBool(args, "perBatchBudget") == true && statements.Count > 0)
                {
                    var captureRows = OptInt(args, "captureRows");
                    maxRows = captureRows.HasValue
                        ? Math.Max(1, Math.Min(5000, Math.Min(Math.Max(1, captureRows.Value), 5000 / statements.Count)))
                        : Math.Max(1, Math.Min(500, Math.Min(Math.Max(1, maxRows), 1000 / statements.Count)));
                }
                var cellLimit = OptInt(args, "cellLimit") ?? 32768;
                var schema = OptString(args, "schema");
                var console = OptString(args, "console");
                var consoleManual = OptBool(args, "consoleManual");

                return await _sessions.ExecuteStatementsAsync(
                    id, console, consoleManual, schema, statements, maxRows, cellLimit, null, ct).ConfigureAwait(false);
            }

            case "db_agent_execute":
            {
                var req = Deserialize<AgentExecuteRequest>(args)
                    ?? throw new StructuredError("INVALID_PARAMS", "Invalid agent execution request.");
                if (_profiles.FindSource(req.Source.Id) != req.Source)
                    throw new StructuredError("PROFILE_CHANGED", "Connection changed. Refresh Agent access.");
                return await _agent.ExecuteAsync(req with { Request = null }, ct).ConfigureAwait(false);
            }

            case "db_release_console":
            {
                var id = RequireString(args, "id");
                var console = RequireString(args, "console");
                await _sessions.ReleaseConsoleAsync(id, console).ConfigureAwait(false);
                return new { ok = true };
            }

            case "db_set_manual_commit":
            {
                var id = RequireString(args, "id");
                var manual = RequireBool(args, "manual");
                await _sessions.SetManualCommitAsync(id, null, manual, ct).ConfigureAwait(false);
                return new { ok = true };
            }

            case "db_set_console_manual_commit":
            {
                var id = RequireString(args, "id");
                var console = RequireString(args, "console");
                var manual = RequireBool(args, "manual");
                await _sessions.SetManualCommitAsync(id, console, manual, ct).ConfigureAwait(false);
                return new { ok = true };
            }

            case "db_finish_transaction":
            {
                var id = RequireString(args, "id");
                var commit = RequireBool(args, "commit");
                await _sessions.FinishTransactionAsync(id, null, commit, ct).ConfigureAwait(false);
                return new { ok = true };
            }

            case "db_finish_console_transaction":
            {
                var id = RequireString(args, "id");
                var console = RequireString(args, "console");
                var commit = RequireBool(args, "commit");
                await _sessions.FinishTransactionAsync(id, console, commit, ct).ConfigureAwait(false);
                return new { ok = true };
            }

            case "db_history":
            {
                var id = RequireString(args, "id");
                return _profiles.GetHistory(id);
            }

            case "db_remove_history":
            {
                var id = RequireString(args, "id");
                List<string>? texts = null;
                if (args.TryGetProperty("texts", out var textsEl) && textsEl.ValueKind == JsonValueKind.Array)
                {
                    texts = Deserialize<List<string>>(textsEl);
                }
                _profiles.RemoveHistory(id, texts);
                return new { ok = true };
            }

            case "db_explain":
            {
                var id = RequireString(args, "id");
                var statement = RequireString(args, "statement");
                var schema = OptString(args, "schema");
                var console = OptString(args, "console");

                return await _sessions.RunSqlAsync(id, console, OptBool(args, "consoleManual"), schema,
                    session => session.Provider.ExplainAsync(session.Connection, session.ActiveTransaction, statement, null, ct), ct).ConfigureAwait(false);
            }

            case "db_table_page":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                var offset = OptInt(args, "offset") ?? 0;
                var limit = OptInt(args, "limit") ?? 50;
                var filter = OptString(args, "filter");
                var defaultPkSort = OptBool(args, "defaultPrimaryKeySort") ?? false;
                var sort = args.TryGetProperty("sort", out var sortEl) && sortEl.ValueKind == JsonValueKind.Array
                    ? Deserialize<List<SortSpec>>(sortEl) ?? []
                    : [];

                return await _sessions.ReadCatalogAsync(id, session =>
                {
                    // Filter expressions contain user SQL. Apply the same policy as the editor.
                    if (!string.IsNullOrWhiteSpace(filter)) session.CheckGuiSql();
                    return session.Provider.GetTablePageAsync(session.Connection, schema, table, offset, limit, sort, filter, ct, defaultPkSort);
                }, ct).ConfigureAwait(false);
            }

            case "db_apply_result_edits":
            case "db_apply_edits":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                var edits = Deserialize<List<TableEdit>>(GetProp(args, "edits")) ?? [];

                var resultKey = cmd == "db_apply_result_edits"
                    ? Deserialize<List<string>>(GetProp(args, "resultKey")) ?? throw new StructuredError("INVALID_EDIT", "Missing result key.")
                    : null;
                return await _sessions.RunAutoCommitAsync(id,
                    session => session.Provider.ApplyTableEditsAsync(session.Connection, null, schema, table, edits, ct, resultKey), ct).ConfigureAwait(false);
            }

            case "cancel_request":
            {
                var id = OptLong(args, "id");
                var cancelled = id.HasValue && _sessions.CancelRequest(id.Value);
                return new { cancelled };
            }

            default:
                throw new StructuredError("COMMAND_NOT_FOUND", $"Unknown database command '{cmd}'.", -32601);
        }
    }

    private static readonly JsonElement EmptyObject = JsonDocument.Parse("{}").RootElement.Clone();

    private static JsonElement GetProp(JsonElement el, string name)
    {
        if (el.TryGetProperty(name, out var prop)) return prop;
        throw new StructuredError("INVALID_PARAMS", $"Missing required parameter '{name}'.", -32602);
    }

    private static string RequireString(JsonElement el, string name)
    {
        var prop = GetProp(el, name);
        if (prop.ValueKind != JsonValueKind.String)
            throw new StructuredError("INVALID_PARAMS", $"Parameter '{name}' must be a string.", -32602);
        return prop.GetString()!;
    }

    private static string? OptString(JsonElement el, string name)
    {
        if (!el.TryGetProperty(name, out var prop) || prop.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return null;
        return prop.ValueKind == JsonValueKind.String ? prop.GetString() : prop.ToString();
    }

    private static int? OptInt(JsonElement el, string name)
    {
        if (!el.TryGetProperty(name, out var prop) || prop.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return null;
        return prop.TryGetInt32(out var v) ? v : null;
    }

    private static long? OptLong(JsonElement el, string name)
    {
        if (!el.TryGetProperty(name, out var prop) || prop.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return null;
        return prop.TryGetInt64(out var v) ? v : null;
    }

    private static bool? OptBool(JsonElement el, string name)
    {
        if (!el.TryGetProperty(name, out var prop) || prop.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
            return null;
        return prop.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => null
        };
    }

    private static bool RequireBool(JsonElement el, string name)
    {
        return OptBool(el, name)
            ?? throw new StructuredError("INVALID_PARAMS", $"Parameter '{name}' must be a boolean.", -32602);
    }

    private static T? Deserialize<T>(JsonElement el)
        => JsonSerializer.Deserialize<T>(el.GetRawText(), JsonRpcTransport.JsonOptions);
}
