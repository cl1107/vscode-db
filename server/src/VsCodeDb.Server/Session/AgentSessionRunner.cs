namespace VsCodeDb.Server.Session;

using System.Data.Common;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Providers;
using VsCodeDb.Server.Sql;
using VsCodeDb.Server.Tunnel;

public sealed record AgentExecuteRequest
{
    public long? Request { get; init; }
    public DataSourceProfile Source { get; init; } = new();
    public string Sql { get; init; } = "";
    public int Limit { get; init; } = 50;
    public bool Write { get; init; }
    public string? Schema { get; init; }
    public string? Password { get; init; }
    public string? SshSecret { get; init; }
    public int CellLimit { get; init; } = 128;
    public int TimeoutSeconds { get; init; } = 60;
}

/// <summary>
/// Native isolated execution runner for AI Agents.
/// Always opens a dedicated, short-lived DbConnection (and SSH tunnel if configured)
/// completely independent of GUI sessions and uncommitted transactions.
/// Enforces database-level read-only transactions when Write=false.
/// </summary>
public sealed class AgentSessionRunner
{
    private const long MaxAgentResultBytes = 256 * 1024;
    private readonly ProviderRegistry _providers;
    private readonly SshTunnelManager _tunnels;
    private readonly SessionManager _sessions;
    private readonly string? _tnsAdmin;

    public AgentSessionRunner(
        ProviderRegistry providers,
        SshTunnelManager tunnels,
        SessionManager sessions,
        string? tnsAdmin)
    {
        _providers = providers;
        _tunnels = tunnels;
        _sessions = sessions;
        _tnsAdmin = tnsAdmin;
    }

    public async Task<ExecutionOutcome> ExecuteAsync(AgentExecuteRequest req, CancellationToken parentCt)
    {
        if (req.Write && req.Source.ReadOnly)
        {
            throw new StructuredError("READ_ONLY_PROFILE", "Cannot execute write SQL on a read-only connection profile.");
        }

        var slices = SqlSplitter.SplitAll(req.Sql, req.Source.Driver);
        if (slices.Count != 1)
        {
            throw new StructuredError("INVALID_SQL", "Send exactly one complete SQL statement.");
        }

        var stmt = slices[0];
        if (!req.Write && SqlDialect.IsMutatingStatement(stmt.Text))
        {
            throw new StructuredError("READ_ONLY_VIOLATION", "Mutating SQL is not allowed in read-only Agent mode.");
        }

        var provider = _providers.Get(req.Source.Driver);
        if (!req.Write && !provider.SupportsEnforcedReadOnly)
        {
            throw new StructuredError(
                "READ_ONLY_UNSUPPORTED",
                $"Driver '{req.Source.Driver}' does not provide database-enforced read-only sessions.");
        }
        if (!provider.SupportsSingleAgentStatement)
            throw new StructuredError("SQL_UNSUPPORTED", "Single-statement execution cannot be guaranteed for this driver.");
        var schema = string.IsNullOrWhiteSpace(req.Schema) ? req.Source.Options?.DefaultSchema : req.Schema;
        if (!string.IsNullOrWhiteSpace(schema)) ManagedSession.ValidateSchema(req.Source, schema);
        var limit = Math.Clamp(req.Limit, 1, 100);
        var cellLimit = Math.Clamp(req.CellLimit, 64, 4096);
        var timeout = Math.Clamp(req.TimeoutSeconds, 1, 120);

        using var cts = _sessions.RegisterRequest(req.Request, parentCt);
        var ct = cts.Token;

        TunnelEndpoint? tunnel = null;
        DbConnection? conn = null;
        DbTransaction? roTx = null;

        try
        {
            ct.ThrowIfCancellationRequested();
            tunnel = _tunnels.OpenTunnel(req.Source, req.SshSecret);
            var ctx = new ConnectionContext(
                req.Source,
                tunnel.Host,
                tunnel.Port,
                DatabaseOverride: null,
                Password: req.Password,
                ReadOnlyConnection: !req.Write,
                TnsAdmin: _tnsAdmin);

            conn = await provider.OpenConnectionAsync(ctx, ct).ConfigureAwait(false);

            if (!req.Write)
            {
                roTx = await provider.BeginReadOnlyTransactionAsync(conn, ct).ConfigureAwait(false);
            }

            if (!string.IsNullOrWhiteSpace(schema))
            {
                await provider.SetActiveSchemaAsync(conn, roTx, schema, ct).ConfigureAwait(false);
            }

            ct.ThrowIfCancellationRequested();
            var payload = await provider.ExecuteStatementAsync(
                conn,
                roTx,
                stmt.Text,
                new ExecuteOptions(limit, cellLimit, timeout, MaxAgentResultBytes),
                ct).ConfigureAwait(false);

            return new ExecutionOutcome
            {
                Statement = stmt,
                Result = payload
            };
        }
        finally
        {
            if (roTx is not null)
            {
                try { await roTx.RollbackAsync(CancellationToken.None).ConfigureAwait(false); } catch { }
                try { await roTx.DisposeAsync().ConfigureAwait(false); } catch { }
            }
            if (conn is not null)
            {
                try { await conn.DisposeAsync().ConfigureAwait(false); } catch { }
            }
            tunnel?.Lease.Dispose();
            _sessions.UnregisterRequest(req.Request, cts);
        }
    }
}
