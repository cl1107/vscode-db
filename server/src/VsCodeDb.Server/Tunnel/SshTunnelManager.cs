namespace VsCodeDb.Server.Tunnel;

using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using Renci.SshNet;
using Renci.SshNet.Common;
using VsCodeDb.Server.Protocol;

public sealed record TunnelEndpoint(string Host, int Port, IDisposable Lease);

/// <summary>
/// Manages SSH tunnels using SSH.NET with known_hosts host-key verification and trust recording.
/// </summary>
public sealed class SshTunnelManager : IDisposable
{
    private readonly ConcurrentDictionary<string, (string Host, int Port, string KeyType, byte[] KeyData)> _untrustedHostKeys = new(StringComparer.Ordinal);

    public TunnelEndpoint OpenTunnel(DataSourceProfile source, string? sshSecret)
    {
        var ssh = source.Ssh;
        if (ssh is null || !ssh.Enabled)
        {
            return new TunnelEndpoint(source.Host ?? "localhost", source.Port ?? 0, NullDisposable.Instance);
        }

        if (source.Driver == "oracle" && (string.IsNullOrWhiteSpace(source.Host) || source.Database?.TrimStart().StartsWith('(') == true))
            throw new StructuredError("SSH_CONFIG_INVALID", "For Oracle over SSH, use a host and service name or SID. TNS aliases and descriptors cannot be safely forwarded.");
        var sshHost = ssh.Host.Trim();
        var sshPort = ssh.Port is > 0 and <= 65535 ? ssh.Port.Value : 22;
        var sshUser = ssh.User.Trim();
        if (string.IsNullOrEmpty(sshHost) || sshHost.Any(char.IsWhiteSpace) || sshHost.IndexOfAny([',', '*', '?', '!', '|', '@']) >= 0 || string.IsNullOrEmpty(sshUser))
        {
            throw new StructuredError("SSH_CONFIG_INVALID", "SSH host and user are required when SSH tunnel is enabled.");
        }

        var targetHost = string.IsNullOrWhiteSpace(source.Host) ? "127.0.0.1" : source.Host.Trim();
        var targetPort = source.Port ?? DefaultPortFor(source.Driver);

        var connInfo = BuildConnectionInfo(sshHost, sshPort, sshUser, ssh.Auth, ssh.KeyFile, sshSecret);
        var client = new SshClient(connInfo);
        StructuredError? rejection = null;
        AttachHostKeyVerification(client, source.Id, sshHost, sshPort, error => rejection = error);

        try
        {
            client.Connect();
            var forwarded = new ForwardedPortLocal(IPAddress.Loopback.ToString(), 0, targetHost, (uint)targetPort);
            client.AddForwardedPort(forwarded);
            forwarded.Start();
            return new TunnelEndpoint("127.0.0.1", (int)forwarded.BoundPort, new TunnelLease(client, forwarded));
        }
        catch (StructuredError)
        {
            client.Dispose();
            throw;
        }
        catch (Exception ex)
        {
            client.Dispose();
            if (rejection != null) throw rejection;
            throw new StructuredError("SSH_TUNNEL_FAILED", $"SSH tunnel connection failed: {ex.Message}", inner: ex);
        }
    }

    public string TestTunnel(DataSourceProfile source, string? sshSecret)
    {
        using var ep = OpenTunnel(source, sshSecret).Lease;
        return $"SSH tunnel established to {source.Ssh?.Host}:{source.Ssh?.Port ?? 22}.";
    }

    public void TrustPendingHost(string sourceId, string host, int port, string fingerprint)
    {
        if (!_untrustedHostKeys.TryRemove(sourceId, out var pending) ||
            pending.Host != host || pending.Port != port || Fingerprint(pending.KeyData) != fingerprint ||
            CheckKnownHosts(pending.Host, pending.Port, pending.KeyType, pending.KeyData) != KnownHostStatus.Unknown)
        {
            throw new StructuredError("SSH_HOST_NOT_PENDING", "No pending untrusted SSH host key found for this connection.");
        }

        var sshDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ssh");
        Directory.CreateDirectory(sshDir);
        var knownHostsPath = Path.Combine(sshDir, "known_hosts");
        var hostToken = pending.Port == 22 ? pending.Host : $"[{pending.Host}]:{pending.Port}";
        var line = $"{hostToken} {pending.KeyType} {Convert.ToBase64String(pending.KeyData)}{Environment.NewLine}";
        File.AppendAllText(knownHostsPath, line);
    }

    private static string Fingerprint(byte[] key) => "SHA256:" + Convert.ToBase64String(SHA256.HashData(key)).TrimEnd('=');

    private void AttachHostKeyVerification(SshClient client, string sourceId, string host, int port, Action<StructuredError> reject)
    {
        client.HostKeyReceived += (sender, e) =>
        {
            var known = CheckKnownHosts(host, port, e.HostKeyName, e.HostKey);
            if (known == KnownHostStatus.Matched)
            {
                e.CanTrust = true;
                return;
            }

            e.CanTrust = false;
            var fingerprint = Fingerprint(e.HostKey);
            if (known == KnownHostStatus.Mismatch)
            {
                _untrustedHostKeys.TryRemove(sourceId, out _);
                reject(new StructuredError("SSH_HOST_KEY_MISMATCH",
                    $"SSH host key mismatch for {host}:{port} ({e.HostKeyName} {fingerprint}). Refusing to connect."));
                return;
            }
            _untrustedHostKeys[sourceId] = (host, port, e.HostKeyName, e.HostKey.ToArray());
            reject(new StructuredError("SSH_HOST_UNTRUSTED",
                $"Unknown SSH host {host}:{port} ({e.HostKeyName} {fingerprint}). Verify the fingerprint before trusting this host.", fingerprint: fingerprint));
        };
    }

    private enum KnownHostStatus { Unknown, Matched, Mismatch }

    private static KnownHostStatus CheckKnownHosts(string host, int port, string keyType, byte[] keyData)
    {
        var knownHostsPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ssh", "known_hosts");
        if (!File.Exists(knownHostsPath)) return KnownHostStatus.Unknown;

        var hostToken = port == 22 ? host : $"[{host}]:{port}";
        var keyB64 = Convert.ToBase64String(keyData);
        var foundHost = false;

        foreach (var rawLine in File.ReadLines(knownHostsPath))
        {
            var line = rawLine.Trim();
            if (string.IsNullOrEmpty(line) || line.StartsWith('#')) continue;
            var parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 3) continue;
            var hosts = parts[0].Split(',');
            if (!hosts.Any(h => string.Equals(h, hostToken, StringComparison.OrdinalIgnoreCase) ||
                                (port == 22 && string.Equals(h, host, StringComparison.OrdinalIgnoreCase))))
            {
                continue;
            }
            if (string.Equals(parts[1], keyType, StringComparison.Ordinal))
            {
                foundHost = true;
                if (string.Equals(parts[2], keyB64, StringComparison.Ordinal))
                {
                    return KnownHostStatus.Matched;
                }
            }
        }

        return foundHost ? KnownHostStatus.Mismatch : KnownHostStatus.Unknown;
    }

    private static ConnectionInfo BuildConnectionInfo(
        string host, int port, string user, string auth, string keyFile, string? secret)
    {
        var methods = new List<AuthenticationMethod>();

        if (auth == "password")
        {
            methods.Add(new PasswordAuthenticationMethod(user, secret ?? ""));
        }
        else if (auth == "keyPair")
        {
            var resolved = ExpandHome(keyFile);
            if (string.IsNullOrWhiteSpace(resolved) || !File.Exists(resolved))
            {
                throw new StructuredError("SSH_KEY_MISSING", $"SSH private key file not found: {keyFile}");
            }
            var pk = string.IsNullOrEmpty(secret)
                ? new PrivateKeyFile(resolved)
                : new PrivateKeyFile(resolved, secret);
            methods.Add(new PrivateKeyAuthenticationMethod(user, pk));
        }
        else
        {
            // Legacy openSsh profiles use local default keys only.
            var sshDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ssh");
            var candidates = new[] { "id_ed25519", "id_ecdsa", "id_rsa" }
                .Select(f => Path.Combine(sshDir, f))
                .Where(File.Exists)
                .ToList();
            if (!string.IsNullOrWhiteSpace(keyFile))
            {
                var explicitKey = ExpandHome(keyFile);
                if (File.Exists(explicitKey)) candidates.Insert(0, explicitKey);
            }
            var loadedKeys = new List<IPrivateKeySource>();
            foreach (var candidate in candidates)
            {
                try
                {
                    loadedKeys.Add(string.IsNullOrEmpty(secret)
                        ? new PrivateKeyFile(candidate)
                        : new PrivateKeyFile(candidate, secret));
                }
                catch
                {
                    // Try next key.
                }
            }
            if (loadedKeys.Count > 0)
            {
                methods.Add(new PrivateKeyAuthenticationMethod(user, [.. loadedKeys]));
            }
            if (!string.IsNullOrEmpty(secret))
            {
                methods.Add(new PasswordAuthenticationMethod(user, secret));
            }
        }

        if (methods.Count == 0)
        {
            throw new StructuredError("SSH_AUTH_MISSING", "No usable local key. OpenSSH config and agent are not supported. Specify a private key or password.");
        }

        return new ConnectionInfo(host, port, user, [.. methods])
        {
            Timeout = TimeSpan.FromSeconds(15)
        };
    }

    private static string ExpandHome(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return "";
        if (path.StartsWith("~/") || path.StartsWith("~\\"))
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), path[2..]);
        }
        return path;
    }

    private static int DefaultPortFor(string driver) => driver switch
    {
        "postgres" => 5432,
        "mysql" => 3306,
        "sqlServer" => 1433,
        "oracle" => 1521,
        "clickhouse" => 8123,
        _ => 5432
    };

    public void Dispose()
    {
        _untrustedHostKeys.Clear();
    }

    private sealed class NullDisposable : IDisposable
    {
        public static readonly NullDisposable Instance = new();
        public void Dispose() { }
    }

    private sealed class TunnelLease(SshClient client, ForwardedPortLocal port) : IDisposable
    {
        public void Dispose()
        {
            try { port.Stop(); } catch { }
            try { port.Dispose(); } catch { }
            try { client.Disconnect(); } catch { }
            try { client.Dispose(); } catch { }
        }
    }
}
