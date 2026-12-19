namespace VsCodeDb.Server.Storage;

using System.Collections.Concurrent;

/// <summary>
/// Ephemeral in-memory secret store for database passwords and SSH passphrases/passwords.
/// Never persisted to disk.
/// </summary>
public sealed class SecretStore
{
    private readonly ConcurrentDictionary<string, string> _passwords = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, string> _sshSecrets = new(StringComparer.Ordinal);

    public void SetPassword(string sourceId, string? password)
    {
        var key = ProfileStore.BaseSourceId(sourceId);
        if (password is null) _passwords.TryRemove(key, out _);
        else _passwords[key] = password;
    }

    public string? GetPassword(string sourceId)
    {
        var key = ProfileStore.BaseSourceId(sourceId);
        return _passwords.TryGetValue(key, out var val) ? val : null;
    }

    public void SetSshSecret(string sourceId, string? secret)
    {
        var key = ProfileStore.BaseSourceId(sourceId);
        if (secret is null) _sshSecrets.TryRemove(key, out _);
        else _sshSecrets[key] = secret;
    }

    public string? GetSshSecret(string sourceId)
    {
        var key = ProfileStore.BaseSourceId(sourceId);
        return _sshSecrets.TryGetValue(key, out var val) ? val : null;
    }

    public void Clear(string sourceId)
    {
        var key = ProfileStore.BaseSourceId(sourceId);
        _passwords.TryRemove(key, out _);
        _sshSecrets.TryRemove(key, out _);
    }
}
