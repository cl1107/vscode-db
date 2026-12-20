namespace VsCodeDb.Server.Storage;

using System.Text.Json;
using VsCodeDb.Server.Protocol;

/// <summary>
/// Thread-safe, atomic JSON persistence for saved connection profiles, folders, and query history.
/// Never writes passwords or SSH secrets to disk.
/// </summary>
public sealed class ProfileStore
{
    private const int MaxHistoryPerSource = 500;
    private readonly string _rootDir;
    private readonly string _historyRoot;
    private readonly string _sourcesPath;
    private readonly string _foldersPath;
    private readonly string _historyDir;
    private readonly object _lock = new();

    public ProfileStore(string rootDir, string? workspaceDir = null)
    {
        _rootDir = rootDir;
        Directory.CreateDirectory(_rootDir);
        SetOwnerOnlyPermissions(_rootDir, isDirectory: true);
        _sourcesPath = Path.Combine(_rootDir, "data-sources.json");
        _foldersPath = Path.Combine(_rootDir, "source-folders.json");
        _historyRoot = string.IsNullOrWhiteSpace(workspaceDir) ? _rootDir : workspaceDir;
        Directory.CreateDirectory(_historyRoot);
        SetOwnerOnlyPermissions(_historyRoot, isDirectory: true);
        _historyDir = Path.Combine(_historyRoot, "history");
        Directory.CreateDirectory(_historyDir);
        SetOwnerOnlyPermissions(_historyDir, isDirectory: true);
    }

    // Atomic rename protects readers. Writers must also hold the lock across
    // the comparison and replacement, including the first legacy import.
    private FileStream LockProfiles()
    {
        var path = Path.Combine(_rootDir, ".profiles.lock");
        for (var attempt = 0; ; attempt++)
        {
            try { return File.Open(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException) when (attempt < 100) { Thread.Sleep(10); }
        }
    }

    public List<DataSourceProfile> GetSources()
    {
        lock (_lock)
        {
            if (!File.Exists(_sourcesPath))
            {
                using var guard = LockProfiles();
                if (File.Exists(_sourcesPath)) return ReadJson<List<DataSourceProfile>>(_sourcesPath) ?? [];
                var migrated = LegacyMigrator.TryReadLegacySources(_rootDir);
                if (migrated is not null)
                {
                    WriteJsonAtomic(_sourcesPath, migrated);
                    return migrated;
                }
            }
            return ReadJson<List<DataSourceProfile>>(_sourcesPath) ?? [];
        }
    }

    public DataSourceProfile? FindSource(string id)
    {
        var baseId = BaseSourceId(id);
        return GetSources().FirstOrDefault(s => s.Id == baseId);
    }

    public void SaveSources(List<DataSourceProfile> sources)
    {
        lock (_lock)
        {
            using var guard = LockProfiles();
            WriteJsonAtomic(_sourcesPath, sources);
        }
    }

    public void ChangeSource(string id, DataSourceProfile? expected, DataSourceProfile? next)
    {
        lock (_lock)
        {
            using var guard = LockProfiles();
            var sources = ReadJson<List<DataSourceProfile>>(_sourcesPath) ??
                LegacyMigrator.TryReadLegacySources(_rootDir) ?? [];
            var old = sources.SingleOrDefault(s => s.Id == id);
            if (old != expected || (next != null && next.Id != id))
                throw new StructuredError("PROFILE_CHANGED", "Connection changed in another window. Refresh and retry.");
            if (next == null) sources.RemoveAll(s => s.Id == id);
            else if (old == null) sources.Add(next);
            else sources[sources.IndexOf(old)] = next with { Options = next.Options ?? old.Options };
            WriteJsonAtomic(_sourcesPath, sources);
        }
    }

    public List<SourceFolder> GetFolders()
    {
        lock (_lock)
        {
            if (!File.Exists(_foldersPath))
            {
                using var guard = LockProfiles();
                if (File.Exists(_foldersPath)) return ReadJson<List<SourceFolder>>(_foldersPath) ?? [];
                var migrated = LegacyMigrator.TryReadLegacyFolders(_rootDir);
                if (migrated is not null)
                {
                    WriteJsonAtomic(_foldersPath, migrated);
                    return migrated;
                }
            }
            return ReadJson<List<SourceFolder>>(_foldersPath) ?? [];
        }
    }

    public void SaveFolders(List<SourceFolder> folders, List<SourceFolder> expected)
    {
        lock (_lock)
        {
            using var guard = LockProfiles();
            var current = ReadJson<List<SourceFolder>>(_foldersPath) ??
                LegacyMigrator.TryReadLegacyFolders(_rootDir) ?? [];
            if (JsonSerializer.Serialize(current) != JsonSerializer.Serialize(expected))
                throw new StructuredError("FOLDERS_CHANGED", "Folders changed in another window. Refresh and retry.");
            WriteJsonAtomic(_foldersPath, folders);
        }
    }

    public List<HistoryEntry> GetHistory(string sourceId)
    {
        lock (_lock)
        {
            return LoadHistoryUnlocked(BaseSourceId(sourceId));
        }
    }

    public void AppendHistory(string sourceId, IEnumerable<string> statements)
    {
        var list = statements
            .Select(s => s.Trim())
            .Where(s => !string.IsNullOrEmpty(s))
            .ToList();
        if (list.Count == 0) return;

        lock (_lock)
        {
            var baseId = BaseSourceId(sourceId);
            var path = HistoryPath(baseId);
            var entries = LoadHistoryUnlocked(baseId);
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            foreach (var sql in list)
            {
                entries.RemoveAll(e => string.Equals(e.Text, sql, StringComparison.Ordinal));
                entries.Insert(0, new HistoryEntry { Text = sql, Time = now });
            }
            if (entries.Count > MaxHistoryPerSource)
            {
                entries.RemoveRange(MaxHistoryPerSource, entries.Count - MaxHistoryPerSource);
            }
            WriteJsonAtomic(path, entries);
        }
    }

    public void RemoveHistory(string sourceId, List<string>? texts)
    {
        lock (_lock)
        {
            var baseId = BaseSourceId(sourceId);
            var path = HistoryPath(baseId);
            if (texts is null || texts.Count == 0)
            {
                // Persist an explicit empty array so clearing history never resurrects legacy entries.
                WriteJsonAtomic(path, new List<HistoryEntry>());
                return;
            }
            var entries = LoadHistoryUnlocked(baseId);
            var set = new HashSet<string>(texts, StringComparer.Ordinal);
            entries.RemoveAll(e => set.Contains(e.Text));
            WriteJsonAtomic(path, entries);
        }
    }

    private List<HistoryEntry> LoadHistoryUnlocked(string baseId)
    {
        var path = HistoryPath(baseId);
        if (!File.Exists(path))
        {
            var migrated = LegacyMigrator.TryReadLegacyHistory(_historyRoot, _rootDir, baseId) ?? [];
            WriteJsonAtomic(path, migrated);
            return new List<HistoryEntry>(migrated);
        }
        return ReadJson<List<HistoryEntry>>(path) ?? [];
    }

    public static string BaseSourceId(string targetId)
    {
        var idx = targetId.IndexOf(':');
        return idx > 0 ? targetId[..idx] : targetId;
    }

    public static string? DatabaseOverride(string targetId)
    {
        var idx = targetId.IndexOf(':');
        return idx > 0 && idx < targetId.Length - 1 ? targetId[(idx + 1)..] : null;
    }

    private string HistoryPath(string baseId)
    {
        var safe = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(baseId)))[..24];
        return Path.Combine(_historyDir, $"{safe}.json");
    }

    private static T? ReadJson<T>(string path)
    {
        if (!File.Exists(path)) return default;
        var text = File.ReadAllText(path);
        if (string.IsNullOrWhiteSpace(text)) return default;
        return JsonSerializer.Deserialize<T>(text, JsonRpcTransport.JsonOptions);
    }

    private static void WriteJsonAtomic<T>(string path, T value)
    {
        var tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        var bytes = JsonSerializer.SerializeToUtf8Bytes(value, JsonRpcTransport.JsonOptions);
        File.WriteAllBytes(tmp, bytes);
        SetOwnerOnlyPermissions(tmp, isDirectory: false);
        File.Move(tmp, path, overwrite: true);
    }

    private static void SetOwnerOnlyPermissions(string path, bool isDirectory)
    {
        if (OperatingSystem.IsWindows()) return;
        try
        {
            File.SetUnixFileMode(path, isDirectory
                ? UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
                : UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
        catch
        {
            // Best-effort on filesystems without POSIX mode bits.
        }
    }
}
