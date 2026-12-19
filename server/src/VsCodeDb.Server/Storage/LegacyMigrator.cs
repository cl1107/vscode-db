namespace VsCodeDb.Server.Storage;

using System.Globalization;
using System.Text;
using System.Text.Json;
using VsCodeDb.Server.Protocol;

/// <summary>
/// Read-only, idempotent one-time migrator from legacy OpenIDEA v0.1.57 storage layouts:
/// - &lt;globalStorage&gt;/project/.openidea/data-sources.toml
/// - &lt;globalStorage&gt;/project/.openidea/data-source-folders.toml
/// - &lt;workspaceStorage&gt;/openidea-home/data/db-history.json
/// Strictly bounded to expected legacy directories. Never modifies, deletes, or chmods legacy files.
/// </summary>
public static class LegacyMigrator
{
    public static List<DataSourceProfile>? TryReadLegacySources(string newStorageDir)
    {
        var parent = Directory.GetParent(newStorageDir)?.FullName;
        if (string.IsNullOrEmpty(parent)) return null;

        var openIdeaDir = Path.Combine(parent, "project", ".openidea");
        var legacyPath = SafeChildPath(openIdeaDir, "data-sources.toml");
        if (legacyPath is null || !File.Exists(legacyPath)) return null;

        try
        {
            var text = File.ReadAllText(legacyPath);
            var parsed = ParseLegacyDataSourcesToml(text);
            return parsed.Count > 0 ? parsed : null;
        }
        catch
        {
            return null;
        }
    }

    public static List<SourceFolder>? TryReadLegacyFolders(string newStorageDir)
    {
        var parent = Directory.GetParent(newStorageDir)?.FullName;
        if (string.IsNullOrEmpty(parent)) return null;

        var openIdeaDir = Path.Combine(parent, "project", ".openidea");
        string[] names = ["data-source-folders.toml", "source-folders.toml"];

        foreach (var name in names)
        {
            var path = SafeChildPath(openIdeaDir, name);
            if (path is null || !File.Exists(path)) continue;
            try
            {
                var parsed = ParseLegacyFoldersToml(File.ReadAllText(path));
                if (parsed.Count > 0) return parsed;
            }
            catch
            {
                // Ignore malformed legacy file and fall back cleanly.
            }
        }
        return null;
    }

    public static List<HistoryEntry>? TryReadLegacyHistory(string historyRootDir, string globalStorageDir, string sourceId)
    {
        if (string.IsNullOrWhiteSpace(sourceId) || sourceId.Contains('/') || sourceId.Contains('\\') || sourceId.Contains(".."))
        {
            return null;
        }

        var parent = Directory.GetParent(historyRootDir)?.FullName;
        if (string.IsNullOrEmpty(parent)) return null;

        var openIdeaDataDir = Path.Combine(parent, "openidea-home", "data");
        var dbHistoryFile = SafeChildPath(openIdeaDataDir, "db-history.json");
        if (dbHistoryFile is null || !File.Exists(dbHistoryFile)) return null;

        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(dbHistoryFile));
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return null;

            var globalParent = Directory.GetParent(globalStorageDir)?.FullName;
            var expectedProject = string.IsNullOrEmpty(globalParent) ? null : Path.Combine(globalParent, "project");
            var expectedCanon = expectedProject is not null ? CanonicalPath(expectedProject) : null;

            JsonElement? matchedProjectMap = null;
            JsonElement? fallbackProjectMap = null;

            foreach (var projProp in doc.RootElement.EnumerateObject())
            {
                if (projProp.Value.ValueKind != JsonValueKind.Object) continue;
                if (expectedProject is not null &&
                    (string.Equals(projProp.Name, expectedProject, StringComparison.Ordinal) ||
                     string.Equals(CanonicalPath(projProp.Name), expectedCanon, StringComparison.Ordinal)))
                {
                    matchedProjectMap = projProp.Value;
                    break;
                }
                if (fallbackProjectMap is null && projProp.Value.TryGetProperty(sourceId, out _))
                {
                    fallbackProjectMap = projProp.Value;
                }
            }

            var targetMap = matchedProjectMap ?? fallbackProjectMap;
            if (targetMap is null || !targetMap.Value.TryGetProperty(sourceId, out var arr) || arr.ValueKind != JsonValueKind.Array)
            {
                return null;
            }

            var entries = new List<HistoryEntry>();
            foreach (var item in arr.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object) continue;
                if (!item.TryGetProperty("text", out var textProp) || textProp.ValueKind != JsonValueKind.String) continue;
                var text = textProp.GetString();
                if (string.IsNullOrWhiteSpace(text)) continue;

                long time = 0;
                if (item.TryGetProperty("time", out var timeProp) && timeProp.ValueKind == JsonValueKind.Number)
                {
                    if (timeProp.TryGetInt64(out var i64)) time = i64;
                    else if (timeProp.TryGetDouble(out var dbl) && double.IsFinite(dbl)) time = (long)Math.Round(dbl);
                }

                entries.Add(new HistoryEntry { Text = text, Time = time });
            }

            return entries.Count > 0 ? entries : null;
        }
        catch
        {
            return null;
        }
    }

    internal static List<DataSourceProfile> ParseLegacyDataSourcesToml(string content)
    {
        var results = new List<DataSourceProfile>();
        Dictionary<string, object?>? current = null;
        Dictionary<string, object?>? currentSsh = null;
        Dictionary<string, object?>? currentOptions = null;
        string section = "";

        void Flush()
        {
            if (current is null) return;
            var id = GetStr(current, "id");
            var driver = GetStr(current, "driver");
            if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(driver)) return;

            SshConfig? ssh = null;
            if (driver != "sqlite" && currentSsh is not null && currentSsh.Count > 0)
            {
                ssh = new SshConfig
                {
                    Enabled = GetBool(currentSsh, "enabled") ?? false,
                    Host = GetStr(currentSsh, "host") ?? "",
                    Port = GetInt(currentSsh, "port"),
                    User = GetStr(currentSsh, "user") ?? "",
                    Auth = GetStr(currentSsh, "auth") ?? "openSsh",
                    KeyFile = GetStr(currentSsh, "keyFile") ?? ""
                };
            }

            SourceOptions? options = null;
            if (currentOptions is not null && currentOptions.Count > 0)
            {
                var tx = NonEmpty(GetStr(currentOptions, "transaction"));
                var defSchema = NonEmpty(GetStr(currentOptions, "defaultSchema"));
                if (tx is not null || defSchema is not null)
                {
                    options = new SourceOptions { Transaction = tx, DefaultSchema = defSchema };
                }
            }

            // Never import password/secret fields even if present in legacy TOML.
            if (driver == "sqlite")
            {
                results.Add(new DataSourceProfile
                {
                    Id = id,
                    Name = NonEmpty(GetStr(current, "name")) ?? id,
                    Driver = driver,
                    ReadOnly = GetBool(current, "readOnly") ?? true,
                    Color = NonEmpty(GetStr(current, "color")),
                    Comment = NonEmpty(GetStr(current, "comment")),
                    File = GetStr(current, "file") ?? "",
                    Options = options
                });
            }
            else
            {
                results.Add(new DataSourceProfile
                {
                    Id = id,
                    Name = NonEmpty(GetStr(current, "name")) ?? id,
                    Driver = driver,
                    ReadOnly = GetBool(current, "readOnly") ?? true,
                    Color = NonEmpty(GetStr(current, "color")),
                    Comment = NonEmpty(GetStr(current, "comment")),
                    Host = GetStr(current, "host") ?? "",
                    Port = GetInt(current, "port"),
                    Database = GetStr(current, "database") ?? "",
                    User = GetStr(current, "user") ?? "",
                    Ssl = NonEmpty(GetStr(current, "ssl")) ?? "prefer",
                    Ssh = ssh,
                    Options = options
                });
            }
        }

        foreach (var (rawLine, key, val) in EnumerateTomlEntries(content))
        {
            if (rawLine is not null)
            {
                if (rawLine == "[[data-source]]" || rawLine == "[[sources]]")
                {
                    Flush();
                    current = new Dictionary<string, object?>(StringComparer.Ordinal);
                    currentSsh = null;
                    currentOptions = null;
                    section = "root";
                }
                else if (rawLine == "[data-source.ssh]" || rawLine == "[sources.ssh]")
                {
                    currentSsh ??= new Dictionary<string, object?>(StringComparer.Ordinal);
                    section = "ssh";
                }
                else if (rawLine == "[data-source.options]" || rawLine == "[sources.options]")
                {
                    currentOptions ??= new Dictionary<string, object?>(StringComparer.Ordinal);
                    section = "options";
                }
                else
                {
                    section = "other";
                }
                continue;
            }

            if (key is null) continue;
            if (section == "root" && current is not null) current[key] = val;
            else if (section == "ssh" && currentSsh is not null) currentSsh[key] = val;
            else if (section == "options" && currentOptions is not null) currentOptions[key] = val;
        }

        Flush();
        return results;
    }

    internal static List<SourceFolder> ParseLegacyFoldersToml(string content)
    {
        var results = new List<SourceFolder>();
        Dictionary<string, object?>? current = null;

        void Flush()
        {
            if (current is null) return;
            var id = GetStr(current, "id");
            var name = GetStr(current, "name");
            if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(name)) return;
            results.Add(new SourceFolder
            {
                Id = id,
                Name = name,
                Order = GetInt(current, "order") ?? results.Count,
                Sources = current.TryGetValue("sources", out var s) && s is List<string> list ? list : []
            });
        }

        foreach (var (header, key, val) in EnumerateTomlEntries(content))
        {
            if (header is not null)
            {
                if (header is "[[folder]]" or "[[source-folder]]" or "[[folders]]")
                {
                    Flush();
                    current = new Dictionary<string, object?>(StringComparer.Ordinal);
                }
                continue;
            }
            if (current is not null && key is not null)
            {
                current[key] = val;
            }
        }

        Flush();
        return results;
    }

    private static IEnumerable<(string? Header, string? Key, object? Value)> EnumerateTomlEntries(string content)
    {
        var lines = content.Split('\n');
        int i = 0;
        while (i < lines.Length)
        {
            var line = StripTomlComment(lines[i]).Trim();
            i++;
            if (string.IsNullOrEmpty(line)) continue;

            if (line.StartsWith('['))
            {
                yield return (line, null, null);
                continue;
            }

            var eq = line.IndexOf('=');
            if (eq <= 0) continue;
            var key = line[..eq].Trim();
            var raw = line[(eq + 1)..].Trim();

            if (raw.StartsWith('['))
            {
                var sb = new StringBuilder(raw);
                while (!EndsWithUnquotedBracket(sb.ToString()) && i < lines.Length)
                {
                    sb.Append('\n');
                    sb.Append(StripTomlComment(lines[i]).Trim());
                    i++;
                }
                yield return (null, key, ParseTomlStringArray(sb.ToString()));
            }
            else
            {
                yield return (null, key, ParseTomlScalar(raw));
            }
        }
    }

    private static bool EndsWithUnquotedBracket(string text)
    {
        bool inStr = false;
        int depth = 0;
        for (int i = 0; i < text.Length; i++)
        {
            char c = text[i];
            if (c == '"' && (i == 0 || text[i - 1] != '\\')) inStr = !inStr;
            else if (!inStr)
            {
                if (c == '[') depth++;
                else if (c == ']') depth--;
            }
        }
        return depth <= 0 && text.Contains(']');
    }

    private static List<string> ParseTomlStringArray(string raw)
    {
        var list = new List<string>();
        int start = raw.IndexOf('[');
        int end = raw.LastIndexOf(']');
        if (start < 0 || end <= start) return list;

        var inner = raw[(start + 1)..end];
        int i = 0;
        while (i < inner.Length)
        {
            while (i < inner.Length && inner[i] != '"') i++;
            if (i >= inner.Length) break;
            int qStart = i++;
            while (i < inner.Length)
            {
                if (inner[i] == '\\' && i + 1 < inner.Length) { i += 2; continue; }
                if (inner[i] == '"') { i++; break; }
                i++;
            }
            var token = inner[qStart..i];
            try
            {
                var parsed = JsonSerializer.Deserialize<string>(token);
                if (parsed is not null) list.Add(parsed);
            }
            catch
            {
                list.Add(token.Trim('"'));
            }
        }
        return list;
    }

    private static object? ParseTomlScalar(string raw)
    {
        if (string.IsNullOrEmpty(raw)) return null;
        if (raw.StartsWith('"'))
        {
            try { return JsonSerializer.Deserialize<string>(raw); }
            catch { return raw.Trim('"'); }
        }
        if (raw == "true") return true;
        if (raw == "false") return false;
        if (int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i)) return i;
        return raw;
    }

    private static string StripTomlComment(string line)
    {
        bool inStr = false;
        for (int i = 0; i < line.Length; i++)
        {
            if (line[i] == '"' && (i == 0 || line[i - 1] != '\\')) inStr = !inStr;
            else if (line[i] == '#' && !inStr) return line[..i];
        }
        return line;
    }

    private static string? SafeChildPath(string expectedDir, string fileName)
    {
        try
        {
            var fullDir = Path.GetFullPath(expectedDir);
            var fullFile = Path.GetFullPath(Path.Combine(fullDir, fileName));
            var prefix = fullDir.EndsWith(Path.DirectorySeparatorChar) ? fullDir : fullDir + Path.DirectorySeparatorChar;
            return fullFile.StartsWith(prefix, StringComparison.Ordinal) ? fullFile : null;
        }
        catch
        {
            return null;
        }
    }

    private static string CanonicalPath(string path)
    {
        try
        {
            var full = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
            if (OperatingSystem.IsMacOS() && full.StartsWith("/var/", StringComparison.Ordinal))
            {
                return "/private" + full;
            }
            return full;
        }
        catch
        {
            return path;
        }
    }

    private static string? NonEmpty(string? value) => string.IsNullOrWhiteSpace(value) ? null : value;
    private static string? GetStr(Dictionary<string, object?> d, string k) => d.TryGetValue(k, out var v) ? v as string : null;
    private static bool? GetBool(Dictionary<string, object?> d, string k) => d.TryGetValue(k, out var v) && v is bool b ? b : null;
    private static int? GetInt(Dictionary<string, object?> d, string k) => d.TryGetValue(k, out var v) && v is int i ? i : null;
}
