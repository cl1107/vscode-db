namespace VsCodeDb.Server.Session;

using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Providers;
using VsCodeDb.Server.Sql;
using VsCodeDb.Server.Storage;
using VsCodeDb.Server.Tunnel;

public sealed class ManagedSession : IAsyncDisposable
{
    public string Key { get; }
    public string TargetId { get; }
    public DataSourceProfile Source { get; }
    public IDbProvider Provider { get; }
    public DbConnection Connection { get; }
    public IDisposable TunnelLease { get; }
    private readonly SemaphoreSlim _gate = new(1, 1);
    private int _closing;
    public bool Closing => Volatile.Read(ref _closing) != 0;

    public async Task EnterAsync(ProfileStore profiles, CancellationToken ct, bool rollback = false)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (Closing || Connection.State != ConnectionState.Open)
                throw new StructuredError("NO_SESSION", "Connection closed. Reconnect before retrying.");
            if (!rollback) EnsureCurrent(profiles);
        }
        catch { Exit(); throw; }
    }

    public void Exit() => _gate.Release();

    public void EnsureCurrent(ProfileStore profiles)
    {
        if (profiles.FindSource(TargetId) != Source)
            throw new StructuredError("PROFILE_CHANGED", "Connection settings changed. Disconnect and reconnect before continuing. Pending work must be rolled back.");
    }
    public bool ManualCommit { get; set; }
    public bool ModeChosen { get; set; }

    private string? _oracleDefault;
    private bool _mysqlSchemaSelected;
    private bool _activeSchemaKnown;
    private string? _activeSchema;

    public void InvalidateActiveSchema()
    {
        _activeSchemaKnown = false;
        _activeSchema = null;
    }

    public async Task SelectSchemaAsync(string? schema, CancellationToken ct)
    {
        schema = string.IsNullOrWhiteSpace(schema) ? Source.Options?.DefaultSchema : schema;
        if (Provider.Driver == "postgres" && string.IsNullOrWhiteSpace(schema))
        {
            if (_activeSchemaKnown && _activeSchema is null) return;
            using var reset = Connection.CreateCommand();
            reset.Transaction = ActiveTransaction;
            reset.CommandText = "RESET search_path";
            await reset.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            _activeSchema = null;
            _activeSchemaKnown = true;
            return;
        }
        if (Provider.Driver == "oracle" && _oracleDefault == null)
        {
            using var current = Connection.CreateCommand();
            current.Transaction = ActiveTransaction;
            current.CommandText = "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM DUAL";
            _oracleDefault = (await current.ExecuteScalarAsync(ct).ConfigureAwait(false))?.ToString();
            if (string.IsNullOrWhiteSpace(_oracleDefault))
                throw new StructuredError("NO_DEFAULT_SCHEMA", "Cannot determine the initial Oracle schema.");
            _activeSchema = _oracleDefault;
            _activeSchemaKnown = true;
        }
        if (string.IsNullOrWhiteSpace(schema)) schema = Provider.Driver switch
        {
            "mysql" => ProfileStore.DatabaseOverride(TargetId) ?? Source.Database,
            "oracle" => _oracleDefault,
            _ => null
        };
        if (string.IsNullOrWhiteSpace(schema))
        {
            if (_mysqlSchemaSelected)
                throw new StructuredError("NO_DEFAULT_SCHEMA", "No default database configured. Select a database or reconnect.");
            return;
        }
        ValidateSchema(Source, schema);
        if (_activeSchemaKnown && string.Equals(_activeSchema, schema, StringComparison.Ordinal))
        {
            return;
        }
        await Provider.SetActiveSchemaAsync(Connection, ActiveTransaction, schema, ct).ConfigureAwait(false);
        _activeSchema = schema;
        _activeSchemaKnown = true;
        if (Provider.Driver == "mysql") _mysqlSchemaSelected = true;
    }

    internal static void ValidateSchema(DataSourceProfile source, string schema)
    {
        if (source.Driver is "sqlServer" or "clickhouse" or "sqlite")
        {
            if ((source.Driver == "sqlite" && schema == "main") ||
                (source.Driver == "clickhouse" && schema == (string.IsNullOrEmpty(source.Database) ? "default" : source.Database))) return;
            throw new StructuredError("SCHEMA_UNSUPPORTED", "This driver cannot switch the execution schema. Select Default and qualify table names explicitly.");
        }
    }

    public void CheckGuiSql()
    {
        if (Source.ReadOnly && Provider.Driver is "sqlServer" or "oracle")
            throw new StructuredError("READ_ONLY_UNSUPPORTED", "Only catalog browsing is available for this read-only profile. GUI SQL cannot guarantee read-only execution on this driver.");
        if (!ModeChosen && Source.Options?.Transaction == "manual")
            throw new StructuredError("MODE_REQUIRED", "This migrated profile uses manual transactions. Enable Manual Commit before executing SQL.");
    }
    public DbTransaction? ActiveTransaction { get; set; }

    public ManagedSession(
        string key,
        string targetId,
        DataSourceProfile source,
        IDbProvider provider,
        DbConnection connection,
        IDisposable tunnelLease)
    {
        Key = key;
        TargetId = targetId;
        Source = source;
        Provider = provider;
        Connection = connection;
        TunnelLease = tunnelLease;
        if (provider.Driver == "postgres")
        {
            _activeSchemaKnown = true;
            _activeSchema = null;
        }
        else if (provider.Driver == "mysql")
        {
            var initialDb = ProfileStore.DatabaseOverride(targetId) ?? source.Database;
            if (!string.IsNullOrWhiteSpace(initialDb))
            {
                _activeSchemaKnown = true;
                _activeSchema = initialDb;
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _closing, 1) != 0) return;
        await _gate.WaitAsync().ConfigureAwait(false);
        if (ActiveTransaction is not null)
        {
            try { await ActiveTransaction.RollbackAsync(CancellationToken.None).ConfigureAwait(false); } catch { }
            try { await ActiveTransaction.DisposeAsync().ConfigureAwait(false); } catch { }
            ActiveTransaction = null;
        }
        try { await Connection.DisposeAsync().ConfigureAwait(false); } catch { }
        try { TunnelLease.Dispose(); } catch { }
        // Queued borrowers must be able to wake and observe Closing.
        Exit();
    }
}

/// <summary>
/// Manages GUI database connections, per-console isolated sessions, manual transactions,
/// and active request cancellation tokens.
/// </summary>
public sealed class SessionManager : IAsyncDisposable
{
    private readonly ProfileStore _profiles;
    private readonly SecretStore _secrets;
    private readonly ProviderRegistry _providers;
    private readonly SshTunnelManager _tunnels;
    private readonly string? _tnsAdmin;

    private readonly ConcurrentDictionary<string, ManagedSession> _sessions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<long, CancellationTokenSource> _activeRequests = new();

    // Serialize opening/retiring the same target, without holding this lock during queries.
    private readonly SemaphoreSlim[] _life = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();
    private SemaphoreSlim Lifecycle(string id) => _life[(uint)StringComparer.Ordinal.GetHashCode(ProfileStore.BaseSourceId(id)) % (uint)_life.Length];

    public SessionManager(
        ProfileStore profiles,
        SecretStore secrets,
        ProviderRegistry providers,
        SshTunnelManager tunnels,
        string? tnsAdmin)
    {
        _profiles = profiles;
        _secrets = secrets;
        _providers = providers;
        _tunnels = tunnels;
        _tnsAdmin = tnsAdmin;
    }

    public CancellationTokenSource RegisterRequest(long? requestId, CancellationToken parentCt)
    {
        var cts = CancellationTokenSource.CreateLinkedTokenSource(parentCt);
        if (requestId.HasValue)
        {
            if (!_activeRequests.TryAdd(requestId.Value, cts))
            {
                cts.Dispose();
                throw new StructuredError("DUPLICATE_REQUEST", "Request is already in progress.");
            }
        }
        return cts;
    }

    public void UnregisterRequest(long? requestId, CancellationTokenSource cts)
    {
        if (requestId.HasValue)
        {
            _activeRequests.TryRemove(new KeyValuePair<long, CancellationTokenSource>(requestId.Value, cts));
        }
        cts.Dispose();
    }

    public bool CancelRequest(long requestId)
    {
        if (_activeRequests.TryGetValue(requestId, out var cts))
        {
            try { cts.Cancel(); } catch { }
            return true;
        }
        return false;
    }

    public List<string> ConnectedTargets()
    {
        return _sessions.Values
            .Where(s => !s.Closing && s.Connection.State == ConnectionState.Open && _profiles.FindSource(s.TargetId) == s.Source)
            .Select(s => s.TargetId)
            .Distinct(StringComparer.Ordinal)
            .ToList();
    }

    public bool IsConnected(string targetId)
    {
        return _sessions.TryGetValue(targetId, out var s)
            && !s.Closing
            && s.Connection.State == ConnectionState.Open
            && _profiles.FindSource(s.TargetId) == s.Source;
    }

    public async Task<string> TestConnectionAsync(DataSourceProfile source, string? password, string? sshSecret, CancellationToken ct)
    {
        var provider = _providers.Get(source.Driver);
        var tunnel = _tunnels.OpenTunnel(source, sshSecret);
        try
        {
            var ctx = new ConnectionContext(source, tunnel.Host, tunnel.Port, null, password, source.ReadOnly, _tnsAdmin);
            await using var conn = await provider.OpenConnectionAsync(ctx, ct).ConfigureAwait(false);
            return await provider.GetVersionAsync(conn, ct).ConfigureAwait(false);
        }
        finally
        {
            tunnel.Lease.Dispose();
        }
    }

    public async Task ConnectAsync(string targetId, CancellationToken ct, DataSourceProfile? expected = null,
        string? password = null, string? sshSecret = null)
    {
        var lifecycle = Lifecycle(targetId);
        await lifecycle.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (expected != null)
            {
                if (_profiles.FindSource(targetId) != expected)
                    throw new StructuredError("PROFILE_CHANGED", "Connection changed in another window. Refresh and retry.");
                _secrets.Set(expected, password, sshSecret);
            }
            await OpenOrGetSessionAsyncLocked(targetId, null, ct).ConfigureAwait(false);
        }
        finally { lifecycle.Release(); }
    }

    public async Task<ManagedSession> GetSessionAsync(string targetId, string? console, CancellationToken ct)
    {
        var key = SessionKey(targetId, console);
        if (_sessions.TryGetValue(key, out var existing) && existing.Connection.State == ConnectionState.Open)
        {
            existing.EnsureCurrent(_profiles);
            return existing;
        }

        // For console sessions, open a dedicated connection if the main target is connected or saved.
        return await OpenOrGetSessionAsync(targetId, console, ct).ConfigureAwait(false);
    }

    private async Task<T> WithSessionAsync<T>(string targetId, string? console, Func<ManagedSession, Task<T>> run, CancellationToken ct)
    {
        var session = await GetSessionAsync(targetId, console, ct).ConfigureAwait(false);
        await session.EnterAsync(_profiles, ct).ConfigureAwait(false);
        try { return await run(session).ConfigureAwait(false); }
        finally { session.Exit(); }
    }

    public Task<T> ReadCatalogAsync<T>(string targetId, Func<ManagedSession, Task<T>> read, CancellationToken ct)
        => WithSessionAsync(targetId, null, async session =>
        {
            // These providers require every command to enlist in the active local transaction.
            if (session.ActiveTransaction != null && session.Source.Driver is "mysql" or "sqlServer")
                throw new StructuredError("MANUAL_TRANSACTION", "Finish the active transaction before browsing this connection.");
            var result = await read(session).ConfigureAwait(false);
            session.EnsureCurrent(_profiles);
            return result;
        }, ct);

    public Task<T> RunAutoCommitAsync<T>(string targetId, Func<ManagedSession, Task<T>> write, CancellationToken ct)
        => WithSessionAsync(targetId, null, session =>
        {
            if (session.Source.ReadOnly)
                throw new StructuredError("READ_ONLY_PROFILE", "Connection is read-only. Changes are not allowed.");
            session.CheckGuiSql();
            if (session.ManualCommit || session.ActiveTransaction != null)
                throw new StructuredError("MANUAL_TRANSACTION", "Return to auto-commit before editing a table or changing databases.");
            return write(session);
        }, ct);

    public Task<T> RunSqlAsync<T>(string targetId, string? console, bool? manual, string? schema,
        Func<ManagedSession, Task<T>> run, CancellationToken ct)
        => WithSessionAsync(targetId, console, async session =>
        {
            session.CheckGuiSql();
            if (manual.HasValue && session.ManualCommit != manual.Value)
                throw new StructuredError("MODE_CHANGED", "Transaction mode changed. Reconnect before executing SQL.");
            if (session.ManualCommit && session.ActiveTransaction is null)
                session.ActiveTransaction = await session.Connection.BeginTransactionAsync(ct).ConfigureAwait(false);
            await session.SelectSchemaAsync(schema, ct).ConfigureAwait(false);
            return await run(session).ConfigureAwait(false);
        }, ct);

    public async Task DisconnectAsync(string targetId, bool wholeSource)
    {
        var lifecycle = Lifecycle(targetId);
        await lifecycle.WaitAsync().ConfigureAwait(false);
        try { await DisconnectAsyncLocked(targetId, wholeSource).ConfigureAwait(false); }
        finally { lifecycle.Release(); }
    }

    private async Task DisconnectAsyncLocked(string targetId, bool wholeSource)
    {
        var baseId = ProfileStore.BaseSourceId(targetId);
        var keysToRemove = _sessions.ToArray().Where(pair =>
        {
            var session = pair.Value;
            if (wholeSource)
            {
                return ProfileStore.BaseSourceId(session.TargetId) == baseId;
            }
            return session.TargetId == targetId;
        }).Select(pair => pair.Key).ToList();

        foreach (var key in keysToRemove)
        {
            if (_sessions.TryRemove(key, out var session))
            {
                await session.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    public async Task ReleaseConsoleAsync(string targetId, string console)
    {
        var lifecycle = Lifecycle(targetId);
        await lifecycle.WaitAsync().ConfigureAwait(false);
        try { await ReleaseConsoleAsyncLocked(targetId, console).ConfigureAwait(false); }
        finally { lifecycle.Release(); }
    }

    private async Task ReleaseConsoleAsyncLocked(string targetId, string console)
    {
        var key = SessionKey(targetId, console);
        if (_sessions.TryRemove(key, out var session))
        {
            await session.DisposeAsync().ConfigureAwait(false);
        }
    }

    public async Task SetManualCommitAsync(string targetId, string? console, bool manual, CancellationToken ct)
    {
        var session = !manual && _sessions.TryGetValue(SessionKey(targetId, console), out var active)
            ? active : await GetSessionAsync(targetId, console, ct).ConfigureAwait(false);
        await session.EnterAsync(_profiles, ct, rollback: !manual).ConfigureAwait(false);
        try
        {
            if (!manual && session.ActiveTransaction is not null)
            {
                try { await session.ActiveTransaction.RollbackAsync(ct).ConfigureAwait(false); } catch { }
                await session.ActiveTransaction.DisposeAsync().ConfigureAwait(false);
                session.ActiveTransaction = null;
                session.InvalidateActiveSchema();
            }
            session.ManualCommit = manual;
            session.ModeChosen = true;
        }
        finally
        {
            session.Exit();
        }
    }

    public async Task FinishTransactionAsync(string targetId, string? console, bool commit, CancellationToken ct)
    {
        var key = SessionKey(targetId, console);
        if (!_sessions.TryGetValue(key, out var session))
        {
            throw new StructuredError("NO_SESSION", "No active database session found for this transaction.");
        }

        await session.EnterAsync(_profiles, ct, rollback: !commit).ConfigureAwait(false);
        try
        {
            if (session.ActiveTransaction is null) return;
            try
            {
                if (commit) await session.ActiveTransaction.CommitAsync(ct).ConfigureAwait(false);
                else
                {
                    await session.ActiveTransaction.RollbackAsync(ct).ConfigureAwait(false);
                    session.InvalidateActiveSchema();
                }
            }
            finally
            {
                await session.ActiveTransaction.DisposeAsync().ConfigureAwait(false);
                session.ActiveTransaction = null;
            }
        }
        finally
        {
            session.Exit();
        }
    }

    public async Task<List<ExecutionOutcome>> ExecuteStatementsAsync(
        string targetId,
        string? console,
        bool? consoleManual,
        string? schema,
        List<StatementSlice> statements,
        int maxRows,
        int cellLimit,
        long? requestId,
        CancellationToken parentCt)
    {
        if (statements.Count > 5000 || statements.Sum(s => (long)s.Text.Length) > 2_000_000)
            throw new StructuredError("BATCH_TOO_LARGE", "Run a smaller SQL batch.");
        using var cts = RegisterRequest(requestId, parentCt);
        var ct = cts.Token;

        try
        {
            return await RunSqlAsync(targetId, console, consoleManual, schema, async session =>
            {
                var outcomes = new List<ExecutionOutcome>(statements.Count);
                var executedTexts = new List<string>(statements.Count);

                // Reserve 16 MiB of the 48 MiB frame for statement text and RPC metadata.
                long remainingBytes = 32L * 1024 * 1024;
                foreach (var stmt in statements)
                {
                    ct.ThrowIfCancellationRequested();
                    session.EnsureCurrent(_profiles);
                    if (session.Source.ReadOnly && SqlDialect.IsMutatingStatement(stmt.Text))
                    {
                        outcomes.Add(new ExecutionOutcome
                        {
                            Statement = stmt,
                            Error = "Connection is read-only. Mutating statements are not allowed."
                        });
                        continue;
                    }

                    try
                    {
                        if (MayChangeSessionSchema(session.Provider.Driver, stmt.Text))
                        {
                            session.InvalidateActiveSchema();
                        }
                        var payload = await session.Provider.ExecuteStatementAsync(
                            session.Connection,
                            session.ActiveTransaction,
                            stmt.Text,
                            new ExecuteOptions(maxRows, cellLimit, MaxResultBytes: remainingBytes),
                            ct).ConfigureAwait(false);

                        remainingBytes -= payload.EstimatedBytes;
                        if (remainingBytes < 0)
                            throw new StructuredError("RESULT_TOO_LARGE", "Result exceeded the batch size limit.");
                        executedTexts.Add(stmt.Text);
                        outcomes.Add(new ExecutionOutcome
                        {
                            Statement = stmt,
                            Result = payload
                        });
                    }
                    catch (StructuredError ex) when (ex.Code == "RESULT_TOO_LARGE")
                    {
                        outcomes.Add(new ExecutionOutcome
                        {
                            Statement = stmt,
                            Error = "Result too large. This statement may have executed. Remaining statements skipped. Check the database before retrying."
                        });
                        break;
                    }
                    catch (OperationCanceledException)
                    {
                        throw;
                    }
                    catch (Exception ex) when (!ct.IsCancellationRequested)
                    {
                        session.InvalidateActiveSchema();
                        var error = StructuredError.Sanitize(ex.Message);
                        remainingBytes -= 6L * error.Length;
                        if (remainingBytes < 0) error += " Batch response limit reached. Remaining statements skipped.";
                        outcomes.Add(new ExecutionOutcome { Statement = stmt, Error = error });
                        if (remainingBytes < 0) break;
                    }
                }

                if (executedTexts.Count > 0)
                {
                    _profiles.AppendHistory(targetId, executedTexts);
                }

                return outcomes;
            }, ct).ConfigureAwait(false);
        }
        finally
        {
            UnregisterRequest(requestId, cts);
        }
    }

    private async Task<ManagedSession> OpenOrGetSessionAsync(string targetId, string? console, CancellationToken ct)
    {
        var lifecycle = Lifecycle(targetId);
        await lifecycle.WaitAsync(ct).ConfigureAwait(false);
        try { return await OpenOrGetSessionAsyncLocked(targetId, console, ct).ConfigureAwait(false); }
        finally { lifecycle.Release(); }
    }

    private async Task<ManagedSession> OpenOrGetSessionAsyncLocked(string targetId, string? console, CancellationToken ct)
    {
        var key = SessionKey(targetId, console);
        if (_sessions.TryGetValue(key, out var existing) && existing.Connection.State == ConnectionState.Open)
        {
            existing.EnsureCurrent(_profiles);
            return existing;
        }

        var source = _profiles.FindSource(targetId)
            ?? throw new StructuredError("SOURCE_NOT_FOUND", $"Connection profile '{targetId}' was not found.");

        if (existing?.ManualCommit == true)
            throw new StructuredError("SESSION_LOST", "Manual transaction session lost. Disconnect before reconnecting.");
        var provider = _providers.Get(source.Driver);
        var dbOverride = ProfileStore.DatabaseOverride(targetId);
        var (password, sshSecret) = _secrets.Get(source);

        var tunnel = _tunnels.OpenTunnel(source, sshSecret);
        try
        {
            var ctx = new ConnectionContext(source, tunnel.Host, tunnel.Port, dbOverride, password, source.ReadOnly, _tnsAdmin);
            var conn = await provider.OpenConnectionAsync(ctx, ct).ConfigureAwait(false);
            var session = new ManagedSession(key, targetId, source, provider, conn, tunnel.Lease);
            try { session.EnsureCurrent(_profiles); }
            catch { await conn.DisposeAsync().ConfigureAwait(false); throw; }

            if (_sessions.TryRemove(key, out var old))
            {
                await old.DisposeAsync().ConfigureAwait(false);
            }
            _sessions[key] = session;
            return session;
        }
        catch
        {
            tunnel.Lease.Dispose();
            throw;
        }
    }

    private static bool MayChangeSessionSchema(string driver, string sql)
    {
        if (driver is not ("mysql" or "postgres" or "oracle")) return false;
        var span = sql.AsSpan().TrimStart();
        while (span.Length >= 2)
        {
            if (span[0] == '-' && span[1] == '-')
            {
                var nl = span.IndexOf('\n');
                span = nl >= 0 ? span[(nl + 1)..].TrimStart() : ReadOnlySpan<char>.Empty;
                continue;
            }
            if (span[0] == '/' && span[1] == '*')
            {
                var end = span.IndexOf("*/", StringComparison.Ordinal);
                span = end >= 0 ? span[(end + 2)..].TrimStart() : ReadOnlySpan<char>.Empty;
                continue;
            }
            break;
        }
        if (span.IsEmpty) return false;
        return driver switch
        {
            "mysql" => StartsWithKeyword(span, "USE") || StartsWithKeyword(span, "CALL"),
            "postgres" => StartsWithKeyword(span, "SET") || StartsWithKeyword(span, "RESET") || StartsWithKeyword(span, "DISCARD") || StartsWithKeyword(span, "CALL") || StartsWithKeyword(span, "DO"),
            "oracle" => StartsWithKeyword(span, "ALTER") || StartsWithKeyword(span, "BEGIN") || StartsWithKeyword(span, "CALL") || StartsWithKeyword(span, "DECLARE"),
            _ => false
        };
    }

    private static bool StartsWithKeyword(ReadOnlySpan<char> span, string keyword)
    {
        if (span.Length < keyword.Length) return false;
        if (!span[..keyword.Length].Equals(keyword.AsSpan(), StringComparison.OrdinalIgnoreCase)) return false;
        return span.Length == keyword.Length || !char.IsLetterOrDigit(span[keyword.Length]) && span[keyword.Length] != '_';
    }

    private static string SessionKey(string targetId, string? console)
        => string.IsNullOrWhiteSpace(console) ? targetId : $"{targetId}::console::{console}";

    public async ValueTask DisposeAsync()
    {
        foreach (var (_, cts) in _activeRequests)
        {
            try { cts.Cancel(); cts.Dispose(); } catch { }
        }
        _activeRequests.Clear();

        foreach (var key in _sessions.Keys.ToList())
        {
            if (_sessions.TryRemove(key, out var session))
            {
                await session.DisposeAsync().ConfigureAwait(false);
            }
        }
    }
}
