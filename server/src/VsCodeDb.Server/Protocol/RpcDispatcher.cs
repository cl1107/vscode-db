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
    public const int ProtocolVersion = 1;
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

        return await DispatchCommandAsync(cmd, args, ct).ConfigureAwait(false);
    }

    private async Task<object?> DispatchCommandAsync(string cmd, JsonElement args, CancellationToken ct)
    {
        switch (cmd)
        {
            case "db_sources":
                return _profiles.GetSources();

            case "db_save_sources":
            {
                var sources = Deserialize<List<DataSourceProfile>>(GetProp(args, "sources")) ?? [];
                _profiles.SaveSources(sources);
                return new { ok = true };
            }

            case "db_source_folders":
                return _profiles.GetFolders();

            case "db_save_source_folders":
            {
                var folders = Deserialize<List<SourceFolder>>(GetProp(args, "folders")) ?? [];
                _profiles.SaveFolders(folders);
                return new { ok = true };
            }

            case "db_set_password":
            {
                var id = RequireString(args, "id");
                var password = OptString(args, "password");
                _secrets.SetPassword(id, password);
                return new { ok = true };
            }

            case "db_set_ssh_secret":
            {
                var id = RequireString(args, "id");
                var secret = OptString(args, "secret");
                _secrets.SetSshSecret(id, secret);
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
                _tunnels.TrustPendingHost(id);
                return new { ok = true };
            }

            case "db_connect":
            {
                var id = RequireString(args, "id");
                await _sessions.ConnectAsync(id, ct).ConfigureAwait(false);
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
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try { return await session.Provider.GetDatabasesAsync(session.Connection, session.Source, ct).ConfigureAwait(false); }
                finally { session.Gate.Release(); }
            }

            case "db_create_database":
            {
                var id = RequireString(args, "id");
                var statement = RequireString(args, "statement");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    await session.Provider.CreateDatabaseAsync(session.Connection, statement, ct).ConfigureAwait(false);
                    return new { ok = true };
                }
                finally { session.Gate.Release(); }
            }

            case "db_drop_database":
            {
                var id = RequireString(args, "id");
                var statement = RequireString(args, "statement");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    await session.Provider.DropDatabaseAsync(session.Connection, statement, ct).ConfigureAwait(false);
                    return new { ok = true };
                }
                finally { session.Gate.Release(); }
            }

            case "db_schemas":
            {
                var id = RequireString(args, "id");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try { return await session.Provider.GetSchemasAsync(session.Connection, ct).ConfigureAwait(false); }
                finally { session.Gate.Release(); }
            }

            case "db_tables":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try { return await session.Provider.GetTablesAsync(session.Connection, schema, ct).ConfigureAwait(false); }
                finally { session.Gate.Release(); }
            }

            case "db_table_details":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try { return await session.Provider.GetTableDetailsAsync(session.Connection, schema, table, ct).ConfigureAwait(false); }
                finally { session.Gate.Release(); }
            }

            case "db_table_grants":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try { return await session.Provider.GetTableGrantsAsync(session.Connection, schema, table, ct).ConfigureAwait(false); }
                finally { session.Gate.Release(); }
            }

            case "db_schema_objects":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try { return await session.Provider.GetSchemaObjectsAsync(session.Connection, schema, ct).ConfigureAwait(false); }
                finally { session.Gate.Release(); }
            }

            case "db_ddl":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try { return await session.Provider.GetTableDdlAsync(session.Connection, schema, table, ct).ConfigureAwait(false); }
                finally { session.Gate.Release(); }
            }

            case "db_object_ddl":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var kind = RequireString(args, "kind");
                var name = RequireString(args, "name");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try { return await session.Provider.GetObjectDdlAsync(session.Connection, schema, kind, name, ct).ConfigureAwait(false); }
                finally { session.Gate.Release(); }
            }

            case "db_completion":
            {
                var id = RequireString(args, "id");
                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try { return await session.Provider.GetCompletionModelAsync(session.Connection, session.Source, ct).ConfigureAwait(false); }
                finally { session.Gate.Release(); }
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
                var statements = Deserialize<List<StatementSlice>>(GetProp(args, "statements")) ?? [];
                var maxRows = OptInt(args, "maxRows") ?? 200;
                var cellLimit = OptInt(args, "cellLimit") ?? 32768;
                var schema = OptString(args, "schema");
                var console = OptString(args, "console");
                var consoleManual = OptBool(args, "consoleManual");
                var requestId = OptLong(args, "request");

                return await _sessions.ExecuteStatementsAsync(
                    id, console, consoleManual, schema, statements, maxRows, cellLimit, requestId, ct).ConfigureAwait(false);
            }

            case "db_agent_execute":
            {
                var req = Deserialize<AgentExecuteRequest>(args)
                    ?? throw new StructuredError("INVALID_PARAMS", "Invalid agent execution request.");
                return await _agent.ExecuteAsync(req, ct).ConfigureAwait(false);
            }

            case "db_release_result":
                return new { ok = true };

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
                var requestId = OptLong(args, "request");

                var session = await _sessions.GetSessionAsync(id, console, ct).ConfigureAwait(false);
                using var cts = _sessions.RegisterRequest(requestId, ct);
                try
                {
                    await session.Gate.WaitAsync(cts.Token).ConfigureAwait(false);
                    try
                    {
                        return await session.Provider.ExplainAsync(session.Connection, session.ActiveTransaction, statement, schema, cts.Token).ConfigureAwait(false);
                    }
                    finally { session.Gate.Release(); }
                }
                finally { _sessions.UnregisterRequest(requestId, cts); }
            }

            case "db_table_page":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                var offset = OptInt(args, "offset") ?? 0;
                var limit = OptInt(args, "limit") ?? 50;
                var filter = OptString(args, "filter");
                var requestId = OptLong(args, "request");
                var sort = args.TryGetProperty("sort", out var sortEl) && sortEl.ValueKind == JsonValueKind.Array
                    ? Deserialize<List<SortSpec>>(sortEl) ?? []
                    : [];

                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                using var cts = _sessions.RegisterRequest(requestId, ct);
                try
                {
                    await session.Gate.WaitAsync(cts.Token).ConfigureAwait(false);
                    try
                    {
                        return await session.Provider.GetTablePageAsync(session.Connection, schema, table, offset, limit, sort, filter, cts.Token).ConfigureAwait(false);
                    }
                    finally { session.Gate.Release(); }
                }
                finally { _sessions.UnregisterRequest(requestId, cts); }
            }

            case "db_apply_edits":
            {
                var id = RequireString(args, "id");
                var schema = RequireString(args, "schema");
                var table = RequireString(args, "table");
                var edits = Deserialize<List<TableEdit>>(GetProp(args, "edits")) ?? [];

                var session = await _sessions.GetSessionAsync(id, null, ct).ConfigureAwait(false);
                if (session.Source.ReadOnly)
                {
                    throw new StructuredError("READ_ONLY_PROFILE", "Connection is read-only. Table edits are not allowed.");
                }
                await session.Gate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    return await session.Provider.ApplyTableEditsAsync(session.Connection, session.ActiveTransaction, schema, table, edits, ct).ConfigureAwait(false);
                }
                finally { session.Gate.Release(); }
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
