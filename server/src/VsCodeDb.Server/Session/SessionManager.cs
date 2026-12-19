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
    public SemaphoreSlim Gate { get; } = new(1, 1);
    public bool ManualCommit { get; set; }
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
    }

    public async ValueTask DisposeAsync()
    {
        if (ActiveTransaction is not null)
        {
            try { await ActiveTransaction.RollbackAsync(CancellationToken.None).ConfigureAwait(false); } catch { }
            try { await ActiveTransaction.DisposeAsync().ConfigureAwait(false); } catch { }
            ActiveTransaction = null;
        }
        try { await Connection.DisposeAsync().ConfigureAwait(false); } catch { }
        try { TunnelLease.Dispose(); } catch { }
        Gate.Dispose();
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
            _activeRequests[requestId.Value] = cts;
        }
        return cts;
    }

    public void UnregisterRequest(long? requestId, CancellationTokenSource cts)
    {
        if (requestId.HasValue)
        {
            _activeRequests.TryRemove(requestId.Value, out _);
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
            .Where(s => s.Connection.State == ConnectionState.Open)
            .Select(s => s.TargetId)
            .Distinct(StringComparer.Ordinal)
            .ToList();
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

    public async Task ConnectAsync(string targetId, CancellationToken ct)
    {
        var session = await OpenOrGetSessionAsync(targetId, console: null, ct).ConfigureAwait(false);
        // Verify connection is alive
        if (session.Connection.State != ConnectionState.Open)
        {
            await DisconnectAsync(targetId, wholeSource: false).ConfigureAwait(false);
            await OpenOrGetSessionAsync(targetId, console: null, ct).ConfigureAwait(false);
        }
    }

    public async Task<ManagedSession> GetSessionAsync(string targetId, string? console, CancellationToken ct)
    {
        var key = SessionKey(targetId, console);
        if (_sessions.TryGetValue(key, out var existing) && existing.Connection.State == ConnectionState.Open)
        {
            return existing;
        }

        // For console sessions, open a dedicated connection if the main target is connected or saved.
        return await OpenOrGetSessionAsync(targetId, console, ct).ConfigureAwait(false);
    }

    public async Task DisconnectAsync(string targetId, bool wholeSource)
    {
        var baseId = ProfileStore.BaseSourceId(targetId);
        var keysToRemove = _sessions.Keys.Where(k =>
        {
            var session = _sessions[k];
            if (wholeSource)
            {
                return ProfileStore.BaseSourceId(session.TargetId) == baseId;
            }
            return session.TargetId == targetId;
        }).ToList();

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
        var key = SessionKey(targetId, console);
        if (_sessions.TryRemove(key, out var session))
        {
            await session.DisposeAsync().ConfigureAwait(false);
        }
    }

    public async Task SetManualCommitAsync(string targetId, string? console, bool manual, CancellationToken ct)
    {
        var session = await GetSessionAsync(targetId, console, ct).ConfigureAwait(false);
        await session.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!manual && session.ActiveTransaction is not null)
            {
                try { await session.ActiveTransaction.RollbackAsync(ct).ConfigureAwait(false); } catch { }
                await session.ActiveTransaction.DisposeAsync().ConfigureAwait(false);
                session.ActiveTransaction = null;
            }
            session.ManualCommit = manual;
        }
        finally
        {
            session.Gate.Release();
        }
    }

    public async Task FinishTransactionAsync(string targetId, string? console, bool commit, CancellationToken ct)
    {
        var key = SessionKey(targetId, console);
        if (!_sessions.TryGetValue(key, out var session))
        {
            throw new StructuredError("NO_SESSION", "No active database session found for this transaction.");
        }

        await session.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (session.ActiveTransaction is null) return;
            try
            {
                if (commit) await session.ActiveTransaction.CommitAsync(ct).ConfigureAwait(false);
                else await session.ActiveTransaction.RollbackAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                await session.ActiveTransaction.DisposeAsync().ConfigureAwait(false);
                session.ActiveTransaction = null;
            }
        }
        finally
        {
            session.Gate.Release();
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
        var session = await GetSessionAsync(targetId, console, parentCt).ConfigureAwait(false);
        using var cts = RegisterRequest(requestId, parentCt);
        var ct = cts.Token;

        try
        {
            await session.Gate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (console is not null && consoleManual.HasValue)
                {
                    session.ManualCommit = consoleManual.Value;
                }

                if (session.ManualCommit && session.ActiveTransaction is null)
                {
                    session.ActiveTransaction = await session.Connection.BeginTransactionAsync(ct).ConfigureAwait(false);
                }

                if (!string.IsNullOrWhiteSpace(schema))
                {
                    await session.Provider.SetActiveSchemaAsync(session.Connection, session.ActiveTransaction, schema, ct).ConfigureAwait(false);
                }

                var outcomes = new List<ExecutionOutcome>(statements.Count);
                var executedTexts = new List<string>(statements.Count);

                foreach (var stmt in statements)
                {
                    ct.ThrowIfCancellationRequested();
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
                        var payload = await session.Provider.ExecuteStatementAsync(
                            session.Connection,
                            session.ActiveTransaction,
                            stmt.Text,
                            new ExecuteOptions(maxRows, cellLimit),
                            ct).ConfigureAwait(false);

                        executedTexts.Add(stmt.Text);
                        outcomes.Add(new ExecutionOutcome
                        {
                            Statement = stmt,
                            Result = payload
                        });
                    }
                    catch (OperationCanceledException)
                    {
                        throw;
                    }
                    catch (Exception ex) when (!ct.IsCancellationRequested)
                    {
                        outcomes.Add(new ExecutionOutcome
                        {
                            Statement = stmt,
                            Error = StructuredError.Sanitize(ex.Message)
                        });
                    }
                }

                if (executedTexts.Count > 0)
                {
                    _profiles.AppendHistory(targetId, executedTexts);
                }

                return outcomes;
            }
            finally
            {
                session.Gate.Release();
            }
        }
        finally
        {
            UnregisterRequest(requestId, cts);
        }
    }

    private async Task<ManagedSession> OpenOrGetSessionAsync(string targetId, string? console, CancellationToken ct)
    {
        var key = SessionKey(targetId, console);
        if (_sessions.TryGetValue(key, out var existing) && existing.Connection.State == ConnectionState.Open)
        {
            return existing;
        }

        var source = _profiles.FindSource(targetId)
            ?? throw new StructuredError("SOURCE_NOT_FOUND", $"Connection profile '{targetId}' was not found.");

        var provider = _providers.Get(source.Driver);
        var dbOverride = ProfileStore.DatabaseOverride(targetId);
        var password = _secrets.GetPassword(targetId);
        var sshSecret = _secrets.GetSshSecret(targetId);

        var tunnel = _tunnels.OpenTunnel(source, sshSecret);
        try
        {
            var ctx = new ConnectionContext(source, tunnel.Host, tunnel.Port, dbOverride, password, source.ReadOnly, _tnsAdmin);
            var conn = await provider.OpenConnectionAsync(ctx, ct).ConfigureAwait(false);
            var session = new ManagedSession(key, targetId, source, provider, conn, tunnel.Lease);
            if (source.Options?.Transaction == "manual")
            {
                session.ManualCommit = true;
            }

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
