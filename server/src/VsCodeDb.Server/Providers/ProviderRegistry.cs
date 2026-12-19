namespace VsCodeDb.Server.Providers;

using VsCodeDb.Server.Protocol;

public sealed class ProviderRegistry
{
    private readonly Dictionary<string, IDbProvider> _providers;

    public ProviderRegistry()
    {
        IDbProvider[] all =
        [
            new SqliteProvider(),
            new PostgresProvider(),
            new MySqlProvider(),
            new SqlServerProvider(),
            new OracleProvider(),
            new ClickHouseProvider()
        ];
        _providers = all.ToDictionary(p => p.Driver, StringComparer.Ordinal);
    }

    public IDbProvider Get(string driver)
    {
        if (_providers.TryGetValue(driver, out var provider))
        {
            return provider;
        }
        throw new StructuredError("UNSUPPORTED_DRIVER", $"Unsupported database driver '{driver}'.");
    }

    public IReadOnlyCollection<string> Drivers => _providers.Keys;
}
