using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Providers;
using VsCodeDb.Server.Session;
using VsCodeDb.Server.Storage;
using VsCodeDb.Server.Tunnel;

if (args.Contains("--version"))
{
    Console.WriteLine($"vscode-db-server {RpcDispatcher.ServerVersion} (protocol {RpcDispatcher.ProtocolVersion}, .NET {Environment.Version})");
    return 0;
}

if (!args.Contains("--stdio"))
{
    Console.Error.WriteLine("Usage: vscode-db-server --stdio | --version");
    return 2;
}

var storageDir = Environment.GetEnvironmentVariable("VSCODE_DB_STORAGE");
if (string.IsNullOrWhiteSpace(storageDir))
{
    storageDir = Path.Combine(Environment.CurrentDirectory, ".vscode-db-server");
}
var workspaceStorageDir = Environment.GetEnvironmentVariable("VSCODE_DB_WORKSPACE_STORAGE");
var tnsAdmin = Environment.GetEnvironmentVariable("TNS_ADMIN");

using var shutdownCts = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) =>
{
    e.Cancel = true;
    shutdownCts.Cancel();
};
AppDomain.CurrentDomain.ProcessExit += (_, _) =>
{
    try { shutdownCts.Cancel(); } catch { }
};

using var profiles = new ProfileStore(storageDir, workspaceStorageDir);
var secrets = new SecretStore();
var providers = new ProviderRegistry();
using var tunnels = new SshTunnelManager();
await using var sessions = new SessionManager(profiles, secrets, providers, tunnels, tnsAdmin);
var agent = new AgentSessionRunner(providers, tunnels, sessions, tnsAdmin);
var dispatcher = new RpcDispatcher(profiles, secrets, providers, tunnels, sessions, agent);

using var input = Console.OpenStandardInput();
using var output = Console.OpenStandardOutput();
using var transport = new JsonRpcTransport(input, output, dispatcher.HandleAsync);

await transport.RunAsync(shutdownCts.Token).ConfigureAwait(false);
return 0;
