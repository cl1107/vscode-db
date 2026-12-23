namespace VsCodeDb.Server.Storage;

using System.Text.Json;
using VsCodeDb.Server.Protocol;

/// <summary>
/// Thread-safe, atomic JSON persistence for saved connection profiles, folders, and query history.
/// Uses content-verified in-memory caching for profiles/folders and background coalesced writes
/// for query history so queries never stall on disk I/O while preserving cross-window consistency.
/// Never writes passwords or SSH secrets to disk.
/// </summary>
public sealed class ProfileStore : IDisposable
{
    private const int MaxHistoryPerSource = 500;
    private readonly string _rootDir;
    private readonly string _historyRoot;
    private readonly string _sourcesPath;
    private readonly string _foldersPath;
    private readonly string _historyDir;
    private readonly object _lock = new();

    private byte[]? _cachedSourcesBytes;
    private List<DataSourceProfile>? _cachedSources;
    private Dictionary<string, DataSourceProfile>? _cachedSourcesById;

    private byte[]? _cachedFoldersBytes;
    private List<SourceFolder>? _cachedFolders;

    private readonly Dictionary<string, List<HistoryEntry>> _historyCache = new(StringComparer.Ordinal);
    private readonly HashSet<string> _dirtyHistory = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _flushGate = new(1, 1);
    private Task _pendingFlush = Task.CompletedTask;
    private bool _disposed;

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

    private (List<DataSourceProfile> List, Dictionary<string, DataSourceProfile> ById) LoadSourcesUnlocked()
    {
        if (!File.Exists(_sourcesPath))
        {
            using var guard = LockProfiles();
            if (!File.Exists(_sourcesPath))
            {
                var migrated = LegacyMigrator.TryReadLegacySources(_rootDir);
                if (migrated is not null)
                {
                    var bytes = WriteJsonAtomic(_sourcesPath, migrated);
                    SetSourcesCacheUnlocked(bytes, migrated);
                    return (_cachedSources!, _cachedSourcesById!);
                }
                SetSourcesCacheUnlocked(null, []);
                return (_cachedSources!, _cachedSourcesById!);
            }
        }

        var raw = File.ReadAllBytes(_sourcesPath);
        if (_cachedSourcesBytes is not null &&
            _cachedSources is not null &&
            _cachedSourcesById is not null &&
            raw.AsSpan().SequenceEqual(_cachedSourcesBytes))
        {
            return (_cachedSources, _cachedSourcesById);
        }

        var parsed = raw.Length == 0
            ? []
            : JsonSerializer.Deserialize<List<DataSourceProfile>>(raw, JsonRpcTransport.JsonOptions) ?? [];
        SetSourcesCacheUnlocked(raw, parsed);
        return (_cachedSources!, _cachedSourcesById!);
    }

    private void SetSourcesCacheUnlocked(byte[]? rawBytes, List<DataSourceProfile> sources)
    {
        _cachedSourcesBytes = rawBytes;
        _cachedSources = sources;
        var map = new Dictionary<string, DataSourceProfile>(sources.Count, StringComparer.Ordinal);
        foreach (var s in sources) map[s.Id] = s;
        _cachedSourcesById = map;
    }

    public List<DataSourceProfile> GetSources()
    {
        lock (_lock)
        {
            return [.. LoadSourcesUnlocked().List];
        }
    }

    public DataSourceProfile? FindSource(string id)
    {
        var baseId = BaseSourceId(id);
        lock (_lock)
        {
            return LoadSourcesUnlocked().ById.TryGetValue(baseId, out var profile) ? profile : null;
        }
    }

    public void SaveSources(List<DataSourceProfile> sources)
    {
        lock (_lock)
        {
            using var guard = LockProfiles();
            var bytes = WriteJsonAtomic(_sourcesPath, sources);
            SetSourcesCacheUnlocked(bytes, [.. sources]);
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
            var bytes = WriteJsonAtomic(_sourcesPath, sources);
            SetSourcesCacheUnlocked(bytes, sources);
        }
    }

    public List<SourceFolder> GetFolders()
    {
        lock (_lock)
        {
            if (!File.Exists(_foldersPath))
            {
                using var guard = LockProfiles();
                if (!File.Exists(_foldersPath))
                {
                    var migrated = LegacyMigrator.TryReadLegacyFolders(_rootDir);
                    if (migrated is not null)
                    {
                        _cachedFoldersBytes = WriteJsonAtomic(_foldersPath, migrated);
                        _cachedFolders = migrated;
                        return [.. migrated];
                    }
                    _cachedFoldersBytes = null;
                    _cachedFolders = [];
                    return [];
                }
            }

            var raw = File.ReadAllBytes(_foldersPath);
            if (_cachedFoldersBytes is not null &&
                _cachedFolders is not null &&
                raw.AsSpan().SequenceEqual(_cachedFoldersBytes))
            {
                return [.. _cachedFolders];
            }

            var parsed = raw.Length == 0
                ? []
                : JsonSerializer.Deserialize<List<SourceFolder>>(raw, JsonRpcTransport.JsonOptions) ?? [];
            _cachedFoldersBytes = raw;
            _cachedFolders = parsed;
            return [.. parsed];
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
            _cachedFoldersBytes = WriteJsonAtomic(_foldersPath, folders);
            _cachedFolders = [.. folders];
        }
    }

    public List<HistoryEntry> GetHistory(string sourceId)
    {
        lock (_lock)
        {
            return [.. LoadHistoryUnlocked(BaseSourceId(sourceId))];
        }
    }

    public void AppendHistory(string sourceId, IEnumerable<string> statements)
    {
        var list = statements
            .Select(s => s.Trim())
            .Where(s => !string.IsNullOrEmpty(s))
            .ToList();
        if (list.Count == 0) return;

        bool scheduleFlush = false;
        lock (_lock)
        {
            var baseId = BaseSourceId(sourceId);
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
            _dirtyHistory.Add(baseId);
            if (!_disposed && _pendingFlush.IsCompleted)
            {
                scheduleFlush = true;
            }
        }

        if (scheduleFlush)
        {
            _pendingFlush = Task.Run(FlushDirtyHistoryAsync);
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
                var empty = new List<HistoryEntry>();
                _historyCache[baseId] = empty;
                _dirtyHistory.Remove(baseId);
                WriteJsonAtomic(path, empty);
                return;
            }
            var entries = LoadHistoryUnlocked(baseId);
            var set = new HashSet<string>(texts, StringComparer.Ordinal);
            entries.RemoveAll(e => set.Contains(e.Text));
            _dirtyHistory.Remove(baseId);
            WriteJsonAtomic(path, entries);
        }
    }

    private async Task FlushDirtyHistoryAsync()
    {
        await _flushGate.WaitAsync().ConfigureAwait(false);
        try
        {
            FlushDirtyHistorySync();
        }
        finally
        {
            _flushGate.Release();
        }
    }

    private void FlushDirtyHistorySync()
    {
        while (true)
        {
            List<(string Path, List<HistoryEntry> Snapshot)> batch;
            lock (_lock)
            {
                if (_dirtyHistory.Count == 0) return;
                batch = new List<(string, List<HistoryEntry>)>(_dirtyHistory.Count);
                foreach (var baseId in _dirtyHistory)
                {
                    if (_historyCache.TryGetValue(baseId, out var entries))
                    {
                        batch.Add((HistoryPath(baseId), [.. entries]));
                    }
                }
                _dirtyHistory.Clear();
            }

            foreach (var (path, snapshot) in batch)
            {
                try { WriteJsonAtomic(path, snapshot); }
                catch { /* Best-effort background persistence. */ }
            }
        }
    }

    private List<HistoryEntry> LoadHistoryUnlocked(string baseId)
    {
        if (_historyCache.TryGetValue(baseId, out var cached))
        {
            return cached;
        }
        var path = HistoryPath(baseId);
        List<HistoryEntry> entries;
        if (!File.Exists(path))
        {
            var migrated = LegacyMigrator.TryReadLegacyHistory(_historyRoot, _rootDir, baseId) ?? [];
            WriteJsonAtomic(path, migrated);
            entries = new List<HistoryEntry>(migrated);
        }
        else
        {
            entries = ReadJson<List<HistoryEntry>>(path) ?? [];
        }
        _historyCache[baseId] = entries;
        return entries;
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
        var bytes = File.ReadAllBytes(path);
        if (bytes.Length == 0) return default;
        return JsonSerializer.Deserialize<T>(bytes, JsonRpcTransport.JsonOptions);
    }

    private static byte[] WriteJsonAtomic<T>(string path, T value)
    {
        var tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        var bytes = JsonSerializer.SerializeToUtf8Bytes(value, JsonRpcTransport.JsonOptions);
        File.WriteAllBytes(tmp, bytes);
        SetOwnerOnlyPermissions(tmp, isDirectory: false);
        File.Move(tmp, path, overwrite: true);
        return bytes;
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

    public void Dispose()
    {
        lock (_lock)
        {
            if (_disposed) return;
            _disposed = true;
        }
        try { _pendingFlush.GetAwaiter().GetResult(); } catch { }
        _flushGate.Wait();
        try { FlushDirtyHistorySync(); }
        finally { _flushGate.Release(); }
        _flushGate.Dispose();
    }
}
