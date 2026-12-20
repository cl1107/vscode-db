namespace VsCodeDb.Server.Storage;

using System.Collections.Concurrent;

/// <summary>
/// Ephemeral in-memory secret store for database passwords and SSH passphrases/passwords.
/// Never persisted to disk.
/// </summary>
public sealed class SecretStore
{
    private readonly ConcurrentDictionary<string, (Protocol.DataSourceProfile Profile, string? Password, string? Ssh)> _entries = new(StringComparer.Ordinal);

    public void Set(Protocol.DataSourceProfile source, string? password, string? ssh)
        => _entries[source.Id] = (source, password, ssh);

    public (string? Password, string? Ssh) Get(Protocol.DataSourceProfile source)
    {
        if (!_entries.TryGetValue(source.Id, out var entry)) return (null, null);
        if (entry.Profile != source)
            throw new Protocol.StructuredError("PROFILE_CHANGED", "Connection settings changed. Reconnect before continuing.");
        return (entry.Password, entry.Ssh);
    }

    public void Clear(string sourceId)
    {
        var key = ProfileStore.BaseSourceId(sourceId);
        _entries.TryRemove(key, out _);
    }
}
