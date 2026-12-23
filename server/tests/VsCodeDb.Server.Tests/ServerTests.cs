namespace VsCodeDb.Server.Tests;

using System.Text.Json;
using VsCodeDb.Server.Protocol;
using VsCodeDb.Server.Providers;
using VsCodeDb.Server.Session;
using VsCodeDb.Server.Sql;
using VsCodeDb.Server.Storage;
using VsCodeDb.Server.Tunnel;
using Xunit;

public sealed class SqlSplitterTests
{
    [Theory]
    [InlineData("postgres", "SELECT E'Bob\\'s; book'")]
    [InlineData("mysql", "SELECT 4--2")]
    [InlineData("sqlite", "SELECT [a;b] FROM t")]
    public void PreservesDialectTokens(string driver, string first)
    {
        var sql = first + "; SELECT 2;";
        var parts = SqlSplitter.SplitAll(sql, driver);
        Assert.Equal([first, "SELECT 2"], parts.Select(s => s.Text).ToArray());
        Assert.Equal(first, sql[parts[0].From..parts[0].To]);
        Assert.Equal(first, Assert.Single(SqlSplitter.Split(sql, driver, 4, 4)).Text);
    }

    [Fact]
    public void SplitsUtf16CaretAndMultipleStatements()
    {
        var sql = "SELECT '中文🚲'; SELECT 'second';";
        var offset = sql.IndexOf("second", StringComparison.Ordinal);
        var caret = SqlSplitter.Split(sql, "sqlite", offset, offset);
        Assert.Single(caret);
        Assert.Equal("SELECT 'second'", caret[0].Text);

        var all = SqlSplitter.Split(sql, "sqlite", 0, sql.Length);
        Assert.Equal(2, all.Count);
        Assert.Equal("SELECT '中文🚲'", all[0].Text);
        Assert.Equal("SELECT 'second'", all[1].Text);
    }

    [Fact]
    public void HandlesPostgresDollarQuotingAndNestedComments()
    {
        var sql = "/* outer /* inner */ */ CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN PERFORM 1; END; $fn$ LANGUAGE plpgsql; SELECT 1;";
        var all = SqlSplitter.SplitAll(sql, "postgres");
        Assert.Equal(2, all.Count);
        Assert.Contains("$fn$ BEGIN PERFORM 1; END; $fn$", all[0].Text);
        Assert.Equal("SELECT 1", all[1].Text);
    }

    [Fact]
    public void HandlesSqlServerGoBatchesAndBrackets()
    {
        var sql = "SELECT [a;b] FROM [t]\nGO\nSELECT 2";
        var all = SqlSplitter.SplitAll(sql, "sqlServer");
        Assert.Equal(2, all.Count);
        Assert.Equal("SELECT [a;b] FROM [t]", all[0].Text);
        Assert.Equal("SELECT 2", all[1].Text);
    }

    [Fact]
    public void HandlesOraclePlSqlBlock()
    {
        var sql = "BEGIN\n  INSERT INTO t VALUES (1);\n  COMMIT;\nEND;\n/\nSELECT 1 FROM DUAL;";
        var all = SqlSplitter.SplitAll(sql, "oracle");
        Assert.Equal(2, all.Count);
        Assert.StartsWith("BEGIN", all[0].Text);
        Assert.EndsWith("END;", all[0].Text);
        Assert.Equal("SELECT 1 FROM DUAL", all[1].Text);
    }

    [Fact]
    public void HandlesOracleQQuotesAllDelimiters()
    {
        var sql = "SELECT q'[hello; world's]', Q'{it's; ok}', q'!a;b'c!', q'(x;y)', q'<m;n>' FROM DUAL; SELECT 2 FROM DUAL;";
        var all = SqlSplitter.SplitAll(sql, "oracle");
        Assert.Equal(2, all.Count);
        Assert.Contains("q'[hello; world's]'", all[0].Text);
        Assert.Contains("Q'{it's; ok}'", all[0].Text);
        Assert.Equal("SELECT 2 FROM DUAL", all[1].Text);
    }

    [Fact]
    public void HandlesOracleComplexPlSqlProcedureWithCaseIfLoopNestedBeginAndCrlf()
    {
        var sql = string.Join("\r\n", [
            "-- header comment",
            "CREATE OR REPLACE PROCEDURE p_demo AS",
            "  v NUMBER;",
            "BEGIN",
            "  SELECT CASE WHEN 1=1 THEN 1 ELSE 0 END INTO v FROM DUAL;",
            "  IF v = 1 THEN",
            "    FOR i IN 1..3 LOOP",
            "      CASE i WHEN 1 THEN NULL; ELSE NULL; END CASE;",
            "    END LOOP;",
            "  END IF;",
            "  BEGIN",
            "    NULL;",
            "  END;",
            "END;",
            "/",
            "SELECT '中文🚲;后继' FROM DUAL;"
        ]);

        var all = SqlSplitter.SplitAll(sql, "oracle");
        Assert.Equal(2, all.Count);
        Assert.StartsWith("CREATE OR REPLACE PROCEDURE p_demo AS", all[0].Text);
        Assert.EndsWith("END;", all[0].Text);
        Assert.Equal("SELECT '中文🚲;后继' FROM DUAL", all[1].Text);

        // Caret on second statement with UTF-16 emoji
        var offset = sql.IndexOf("后继", StringComparison.Ordinal);
        var caret = SqlSplitter.Split(sql, "oracle", offset, offset);
        Assert.Single(caret);
        Assert.Equal("SELECT '中文🚲;后继' FROM DUAL", caret[0].Text);
    }

    [Fact]
    public void OracleLegacyPagingSortsBeforeLimitingAndHidesTheRowNumber()
    {
        var sql = SqlDialect.BuildPagedSelect("oracle", "APP", "T", "X > 0", [("X", true)], 50, 50, ["X", "DB_RN"]);
        Assert.StartsWith("SELECT \"X\", \"DB_RN\" FROM (SELECT q.*, ROWNUM DB_RN_", sql);
        Assert.Contains("WHERE X > 0 ORDER BY \"X\" DESC) q WHERE ROWNUM <= 101", sql);
        Assert.EndsWith("WHERE DB_RN_ > 50", sql);
        Assert.Contains("OFFSET 50 ROWS", SqlDialect.BuildPagedSelect("oracle", "APP", "T", null, [], 50, 50));
    }

    [Fact]
    public void OracleBuildDataSourceSupportsSidServiceAliasAndDescriptor()
    {
        Assert.Equal(
            "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=127.0.0.1)(PORT=54321))(CONNECT_DATA=(SID=ORCL)))",
            OracleProvider.BuildDataSource("127.0.0.1", 54321, "sid:ORCL"));
        Assert.Equal("db.example:1521/FREEPDB1", OracleProvider.BuildDataSource("db.example", 1521, "FREEPDB1"));
        Assert.Equal("SAMPLE_ALIAS", OracleProvider.BuildDataSource("", 1521, "SAMPLE_ALIAS"));
        var desc = "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db.example)(PORT=1521))(CONNECT_DATA=(SID=ORCL)))";
        Assert.Equal(desc, OracleProvider.BuildDataSource("", 1521, desc));
    }
}

public sealed class ExplainParserTests
{
    [Fact]
    public void ParsesPostgresJsonPlan()
    {
        var json = """[{"Plan":{"Node Type":"Seq Scan","Relation Name":"items","Total Cost":12.5,"Plans":[{"Node Type":"Index Scan","Index Name":"items_pkey"}]}}]""";
        var nodes = ExplainParser.ParsePostgresJson(json);
        Assert.Equal(2, nodes.Count);
        Assert.Null(nodes[0].Parent);
        Assert.Equal("Seq Scan", nodes[0].Operation);
        Assert.Equal("items", nodes[0].Params);
        Assert.Equal(0, nodes[1].Parent);
        Assert.Equal("Index Scan", nodes[1].Operation);
    }

    [Fact]
    public void ParsesSqlServerXmlPlan()
    {
        var xml = """
        <ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan">
          <BatchSequence><Batch><Statements><StmtSimple>
            <QueryPlan><RelOp PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="10"/></QueryPlan>
          </StmtSimple></Statements></Batch></BatchSequence>
        </ShowPlanXML>
        """;
        var nodes = ExplainParser.ParseSqlServerXml(xml);
        Assert.Single(nodes);
        Assert.Equal("Clustered Index Scan", nodes[0].Operation);
    }
}

public sealed class SqliteEngineTests : IAsyncLifetime
{
    private string _tempDir = "";
    private string _dbFile = "";
    private ProfileStore _profiles = null!;
    private SecretStore _secrets = null!;
    private ProviderRegistry _providers = null!;
    private SshTunnelManager _tunnels = null!;
    private SessionManager _sessions = null!;
    private AgentSessionRunner _agent = null!;

    public Task InitializeAsync()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "vscdb-dotnet-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _dbFile = Path.Combine(_tempDir, "fixture.sqlite");
        File.WriteAllBytes(_dbFile, []);
        _profiles = new ProfileStore(Path.Combine(_tempDir, "state"));
        _secrets = new SecretStore();
        _providers = new ProviderRegistry();
        _tunnels = new SshTunnelManager();
        _sessions = new SessionManager(_profiles, _secrets, _providers, _tunnels, null);
        _agent = new AgentSessionRunner(_providers, _tunnels, _sessions, null);
        return Task.CompletedTask;
    }

    public async Task DisposeAsync()
    {
        await _sessions.DisposeAsync();
        _profiles.Dispose();
        _tunnels.Dispose();
        try { Directory.Delete(_tempDir, recursive: true); } catch { }
    }

    [Fact]
    public async Task CancelIsRegisteredBeforeQueuedWriteStarts()
    {
        _profiles.SaveSources([new() { Id = "x", Driver = "sqlite", File = _dbFile }]);
        var rpc = new RpcDispatcher(_profiles, _secrets, _providers, _tunnels, _sessions, _agent);
        var session = await _sessions.GetSessionAsync("x", null, default);
        await session.EnterAsync(_profiles, default);
        try
        {
            var write = rpc.HandleAsync("invoke", JsonSerializer.SerializeToElement(new
            {
                cmd = "db_execute", args = new { id = "x", request = 47, statements = new[] { new { text = "CREATE TABLE wrong(x)" } } }
            }), default);
            var ack = await rpc.HandleAsync("invoke", JsonSerializer.SerializeToElement(new
            {
                cmd = "cancel_request", args = new { id = 47 }
            }), default);
            Assert.True(JsonSerializer.SerializeToElement(ack).GetProperty("cancelled").GetBoolean());
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => write.WaitAsync(TimeSpan.FromSeconds(3)));
        }
        finally { session.Exit(); }
        using var check = session.Connection.CreateCommand();
        check.CommandText = "SELECT COUNT(*) FROM sqlite_master WHERE name='wrong'";
        Assert.Equal(0L, check.ExecuteScalar());
    }

    [Fact]
    public async Task DisconnectWaitsForTheBorrowerAndConcurrentOpenIsShared()
    {
        _profiles.SaveSources([new() { Id = "x", Driver = "sqlite", File = _dbFile }]);
        var sessions = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ =>
            Task.Run(() => _sessions.GetSessionAsync("x", null, default))));
        Assert.All(sessions, session => Assert.Same(sessions[0], session));
        var first = sessions[0];
        await first.EnterAsync(_profiles, default);
        var close = _sessions.DisconnectAsync("x", true);
        Assert.False(close.IsCompleted);
        first.Exit();
        await close.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.Equal(System.Data.ConnectionState.Closed, first.Connection.State);
        await Assert.ThrowsAsync<StructuredError>(() => first.EnterAsync(_profiles, default));
    }

    [Fact]
    public async Task ManualProfilesRequireAnExplicitChoiceAndMissingFilesStayMissing()
    {
        var source = new DataSourceProfile { Id = "x", Driver = "sqlite", File = _dbFile,
            Options = new SourceOptions { Transaction = "manual", DefaultSchema = "main" } };
        _profiles.SaveSources([source]);
        await _sessions.ConnectAsync("x", default);
        var statements = SqlSplitter.SplitAll("CREATE TABLE t(x)", "sqlite");
        var err = await Assert.ThrowsAsync<StructuredError>(() => _sessions.ExecuteStatementsAsync(
            "x", null, null, null, statements, 10, 128, null, default));
        Assert.Equal("MODE_REQUIRED", err.Code);
        _profiles.ChangeSource("y", null, source with { Id = "y" });
        Assert.Equal(source.Options, _profiles.FindSource("x")!.Options);
        await _sessions.SetManualCommitAsync("x", null, true, default);
        var results = await _sessions.ExecuteStatementsAsync("x", null, null, null, statements, 10, 128, null, default);
        Assert.Null(Assert.Single(results).Error);
        await _sessions.DisconnectAsync("x", true);
        File.Move(_dbFile, _dbFile + ".moved");
        await Assert.ThrowsAsync<Microsoft.Data.Sqlite.SqliteException>(() => _sessions.ConnectAsync("x", default));
        Assert.False(File.Exists(_dbFile));
    }

    [Fact]
    public async Task UnsupportedRequestsAreRejectedBeforeOpeningRemoteConnections()
    {
        var source = new DataSourceProfile { Driver = "sqlServer" };
        var ex = await Assert.ThrowsAsync<StructuredError>(() => _agent.ExecuteAsync(new AgentExecuteRequest
            { Source = source, Sql = "SELECT 1\nSELECT 2", Write = true }, default));
        Assert.Equal("SQL_UNSUPPORTED", ex.Code);
        var oracle = new DataSourceProfile { Driver = "oracle", Host = "", Database = "ALIAS", Ssh = new() { Enabled = true } };
        Assert.Equal("SSH_CONFIG_INVALID", Assert.Throws<StructuredError>(() => _tunnels.OpenTunnel(oracle, null)).Code);
    }

    [Fact]
    public async Task FullLifecyclePrecisionReadOnlyTransactionsCancelAndAgentIsolation()
    {
        var rw = new DataSourceProfile { Id = "rw", Name = "RW", Driver = "sqlite", File = _dbFile, ReadOnly = false };
        var ro = new DataSourceProfile { Id = "ro", Name = "RO", Driver = "sqlite", File = _dbFile, ReadOnly = true };
        _profiles.SaveSources([rw, ro]);

        var ver = await _sessions.TestConnectionAsync(rw, null, null, CancellationToken.None);
        Assert.Contains("SQLite", ver);

        await _sessions.ConnectAsync(rw.Id, CancellationToken.None);
        var setup = await _sessions.ExecuteStatementsAsync(rw.Id, null, null, null,
            SqlSplitter.SplitAll("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'one'), (2, 'two');", "sqlite"),
            100, 1024, null, CancellationToken.None);
        Assert.All(setup, o => Assert.Null(o.Error));

        // 64-bit integer precision + cell truncation
        var prec = await _sessions.ExecuteStatementsAsync(rw.Id, null, null, null,
            SqlSplitter.SplitAll("SELECT 9007199254740993 AS big_int, NULL AS missing, '0123456789abcdef' AS long_txt", "sqlite"),
            10, 8, null, CancellationToken.None);
        Assert.Equal("9007199254740993", prec[0].Result!.Rows![0][0]);
        Assert.Null(prec[0].Result!.Rows![0][1]);
        // cellLimit minimum is 64 in DbProviderBase, verify with >64 char text
        var bigText = new string('x', 100);
        var cut = await _sessions.ExecuteStatementsAsync(rw.Id, null, null, null,
            SqlSplitter.SplitAll($"SELECT '{bigText}' AS txt", "sqlite"),
            10, 64, null, CancellationToken.None);
        Assert.Single(cut[0].Result!.Truncated!);
        Assert.Equal(100, cut[0].Result!.Truncated![0].Length);
        Assert.Equal(64, cut[0].Result!.Rows![0][0]!.Length);

        // Read-only profile blocks mutation
        await _sessions.ConnectAsync(ro.Id, CancellationToken.None);
        var roAttempt = await _sessions.ExecuteStatementsAsync(ro.Id, null, null, null,
            SqlSplitter.SplitAll("INSERT INTO items VALUES (3, 'blocked')", "sqlite"),
            10, 1024, null, CancellationToken.None);
        Assert.NotNull(roAttempt[0].Error);

        // GUI manual transaction + Agent isolated read-only session sees committed state only
        await _sessions.SetManualCommitAsync(rw.Id, null, true, CancellationToken.None);
        await _sessions.ExecuteStatementsAsync(rw.Id, null, null, null,
            SqlSplitter.SplitAll("UPDATE items SET name = 'uncommitted' WHERE id = 1", "sqlite"),
            10, 1024, null, CancellationToken.None);

        var guiSees = await _sessions.ExecuteStatementsAsync(rw.Id, null, null, null,
            SqlSplitter.SplitAll("SELECT name FROM items WHERE id = 1", "sqlite"),
            10, 1024, null, CancellationToken.None);
        Assert.Equal("uncommitted", guiSees[0].Result!.Rows![0][0]);

        // Agent read-only isolated session
        var agentRo = await _agent.ExecuteAsync(new AgentExecuteRequest
        {
            Source = rw,
            Sql = "SELECT name FROM items WHERE id = 1",
            Limit = 10,
            Write = false
        }, CancellationToken.None);
        Assert.Equal("one", agentRo.Result!.Rows![0][0]);

        // Agent read-only blocks write
        await Assert.ThrowsAsync<StructuredError>(() => _agent.ExecuteAsync(new AgentExecuteRequest
        {
            Source = rw,
            Sql = "UPDATE items SET name = 'hacked' WHERE id = 1",
            Limit = 10,
            Write = false
        }, CancellationToken.None));

        // Rollback GUI transaction
        await _sessions.FinishTransactionAsync(rw.Id, null, commit: false, CancellationToken.None);
        await _sessions.SetManualCommitAsync(rw.Id, null, false, CancellationToken.None);

        // Table page + edits
        var session = await _sessions.GetSessionAsync(rw.Id, null, CancellationToken.None);
        var page = await session.Provider.GetTablePageAsync(session.Connection, "main", "items", 0, 1, [new SortSpec { Column = "id", Descending = false }], null, CancellationToken.None);
        Assert.True(page.Result.HasMore);
        Assert.Single(page.Result.Rows!);

        var affected = await session.Provider.ApplyTableEditsAsync(session.Connection, null, "main", "items",
        [
            new TableEdit { Kind = "update", Key = [new KeyPairValue { Column = "id", Value = "1" }], Values = [new CellValuePair { Column = "name", Value = "updated" }] },
            new TableEdit { Kind = "insert", Values = [new CellValuePair { Column = "id", Value = "3" }, new CellValuePair { Column = "name", Value = "three" }] }
        ], CancellationToken.None);
        Assert.Equal(2, affected);

        // Sanitizer never leaks passwords
        var sanitized = StructuredError.Sanitize("Failed: Password=SuperSecret123; Host=db");
        Assert.DoesNotContain("SuperSecret123", sanitized);
        Assert.Contains("Password=***", sanitized);
    }

    [Fact]
    public async Task AgentReadOnlyFailsClosedOnDriversWithoutDatabaseEnforcedReadOnly()
    {
        Assert.False(_providers.Get("sqlServer").SupportsEnforcedReadOnly);
        Assert.True(_providers.Get("sqlite").SupportsEnforcedReadOnly);
        Assert.True(_providers.Get("postgres").SupportsEnforcedReadOnly);
        Assert.True(_providers.Get("mysql").SupportsEnforcedReadOnly);
        Assert.True(_providers.Get("oracle").SupportsEnforcedReadOnly);
        Assert.True(_providers.Get("clickhouse").SupportsEnforcedReadOnly);

        var sqlServerSource = new DataSourceProfile
        {
            Id = "mssql-1",
            Name = "SQL Server",
            Driver = "sqlServer",
            Host = "127.0.0.1",
            Port = 1433,
            Database = "master",
            User = "sa",
            Ssl = "prefer",
            ReadOnly = true
        };

        var err = await Assert.ThrowsAsync<StructuredError>(() => _agent.ExecuteAsync(new AgentExecuteRequest
        {
            Source = sqlServerSource,
            Sql = "SELECT 1",
            Limit = 10,
            Write = false
        }, CancellationToken.None));
        Assert.Equal("READ_ONLY_UNSUPPORTED", err.Code);
    }

    [Fact]
    public void LegacyOpenIdeaRealFormatMigratesAndHistoryWritePathsNeverLoseOrResurrect()
    {
        var upgradeRoot = Path.Combine(_tempDir, "upgrade-real-fixture");
        var legacyOpenIdeaDir = Path.Combine(upgradeRoot, "project", ".openidea");
        var wsADir = Path.Combine(upgradeRoot, "ws-a");
        var wsBDir = Path.Combine(upgradeRoot, "ws-b");
        var legacyWsADataDir = Path.Combine(wsADir, "openidea-home", "data");
        var legacyWsBDataDir = Path.Combine(wsBDir, "openidea-home", "data");
        Directory.CreateDirectory(legacyOpenIdeaDir);
        Directory.CreateDirectory(legacyWsADataDir);
        Directory.CreateDirectory(legacyWsBDataDir);

        // Exact sanitized format emitted by openidea-server 0.1.57
        var legacyTomlPath = Path.Combine(legacyOpenIdeaDir, "data-sources.toml");
        var legacyToml = """
            [[data-source]]
            color = "green"
            comment = "dev sqlite"
            database = ""
            driver = "sqlite"
            file = "/tmp/sample.sqlite"
            host = "localhost"
            id = "sample-sqlite"
            name = "Sample SQLite"
            properties = []
            readOnly = false
            savePassword = false
            ssl = "prefer"
            user = ""

            [data-source.options]
            defaultSchema = ""
            transaction = "auto"

            [[data-source]]
            color = "blue"
            comment = "prod ro"
            database = "appdb"
            driver = "postgres"
            host = "db.example.internal"
            id = "sample-pg"
            name = "Sample PG"
            port = 5432
            properties = []
            readOnly = true
            savePassword = false
            ssl = "verifyFull"
            user = "appuser"
            password = "should-never-be-migrated"

            [data-source.ssh]
            auth = "keyPair"
            config = ""
            enabled = true
            host = "bastion.example.internal"
            keyFile = "~/.ssh/id_ed25519"
            port = 2222
            saveSecret = false
            user = "ops"
            """;
        File.WriteAllText(legacyTomlPath, legacyToml);

        // Exact multiline TOML array format with trailing comma emitted by openidea-server 0.1.57
        var legacyFoldersPath = Path.Combine(legacyOpenIdeaDir, "data-source-folders.toml");
        var legacyFolders = """
            version = 1

            [[folder]]
            id = "folder-1"
            name = "Core DBs"
            order = 0
            sources = [
                "sample-sqlite",
                "sample-pg",
            ]
            """;
        File.WriteAllText(legacyFoldersPath, legacyFolders);

        // Exact nested project-map + floating-point timestamp format in openidea-home/data/db-history.json
        var projectKey = Path.Combine(upgradeRoot, "project");
        var legacyHistAPath = Path.Combine(legacyWsADataDir, "db-history.json");
        var escapedProject = System.Text.Json.JsonSerializer.Serialize(projectKey);
        var legacyHistA = "{" + escapedProject + """:{"sample-sqlite":[{"text":"SELECT 2","time":1797684518112.945},{"text":"SELECT 1","time":1797684518112.238}],"sample-pg":[{"text":"SELECT 10","time":1797684518200.5},{"text":"SELECT 20","time":1797684518100.1}]}}""";
        File.WriteAllText(legacyHistAPath, legacyHistA);

        var legacyHistBPath = Path.Combine(legacyWsBDataDir, "db-history.json");
        var legacyHistB = "{" + escapedProject + """:{"sample-sqlite":[{"text":"SELECT 99","time":1797684519000.25}]}}""";
        File.WriteAllText(legacyHistBPath, legacyHistB);

        var newGlobalDir = Path.Combine(upgradeRoot, "server-state");
        var storeA = new ProfileStore(newGlobalDir, Path.Combine(wsADir, "server-workspace"));
        var storeB = new ProfileStore(newGlobalDir, Path.Combine(wsBDir, "server-workspace"));

        // 1. Sources & multiline folders migrate accurately without leaking passwords
        var sources = storeA.GetSources();
        Assert.Equal(2, sources.Count);
        Assert.Equal("sample-sqlite", sources[0].Id);
        Assert.Equal("green", sources[0].Color);
        Assert.Equal("sample-pg", sources[1].Id);
        Assert.True(sources[1].Ssh?.Enabled);
        Assert.Equal(2222, sources[1].Ssh?.Port);
        Assert.DoesNotContain("should-never-be-migrated", File.ReadAllText(Path.Combine(newGlobalDir, "data-sources.json")));

        var folders = storeA.GetFolders();
        Assert.Single(folders);
        Assert.Equal(["sample-sqlite", "sample-pg"], folders[0].Sources);

        // 2. First operation is AppendHistory (never called GetHistory before) -> must preserve legacy history
        storeA.AppendHistory("sample-sqlite", ["SELECT 3"]);
        var afterAppend = storeA.GetHistory("sample-sqlite");
        Assert.Equal(["SELECT 3", "SELECT 2", "SELECT 1"], afterAppend.Select(h => h.Text).ToList());

        // 3. First operation on sample-pg is partial RemoveHistory -> must keep remaining legacy entries
        storeA.RemoveHistory("sample-pg", ["SELECT 10"]);
        var afterPartial = storeA.GetHistory("sample-pg");
        Assert.Equal(["SELECT 20"], afterPartial.Select(h => h.Text).ToList());

        // 4. First operation on ws-b is clear RemoveHistory(null) -> must persist empty state and NEVER resurrect on read/restart
        storeB.RemoveHistory("sample-sqlite", null);
        Assert.Empty(storeB.GetHistory("sample-sqlite"));
        var storeBRestarted = new ProfileStore(newGlobalDir, Path.Combine(wsBDir, "server-workspace"));
        Assert.Empty(storeBRestarted.GetHistory("sample-sqlite"));

        // Workspace A history remains isolated from Workspace B clear
        var storeARestarted = new ProfileStore(newGlobalDir, Path.Combine(wsADir, "server-workspace"));
        Assert.Equal(["SELECT 3", "SELECT 2", "SELECT 1"], storeARestarted.GetHistory("sample-sqlite").Select(h => h.Text).ToList());

        // 5. Legacy files are untouched byte-for-byte
        Assert.Equal(legacyToml, File.ReadAllText(legacyTomlPath));
        Assert.Equal(legacyFolders, File.ReadAllText(legacyFoldersPath));
        Assert.Equal(legacyHistA, File.ReadAllText(legacyHistAPath));
        Assert.Equal(legacyHistB, File.ReadAllText(legacyHistBPath));

        // 6. Path traversal in sourceId must not read outside expected legacy directory
        Assert.Empty(storeA.GetHistory("../../etc/passwd"));
    }

    [Fact]
    public async Task BulkSqliteCompletionHandlesLargeCatalogTruncationAndCancellation()
    {
        var bulkFile = Path.Combine(_tempDir, "bulk-catalog.sqlite");
        File.WriteAllBytes(bulkFile, []);
        var src = new DataSourceProfile { Id = "bulk", Name = "Bulk", Driver = "sqlite", File = bulkFile, ReadOnly = false };
        _profiles.SaveSources([src]);
        await _sessions.ConnectAsync(src.Id, CancellationToken.None);

        var ddlStatements = Enumerable.Range(1, 80)
            .Select(i => new StatementSlice { Text = $"CREATE TABLE t_{i:D3} (id INTEGER PRIMARY KEY, c1 TEXT, c2 INTEGER)" })
            .ToList();
        var setup = await _sessions.ExecuteStatementsAsync(src.Id, null, null, null, ddlStatements, 10, 128, null, CancellationToken.None);
        Assert.All(setup, o => Assert.Null(o.Error));

        var session = await _sessions.GetSessionAsync(src.Id, null, CancellationToken.None);
        var sqliteProvider = (SqliteProvider)session.Provider;

        // Full bulk load (all 80 tables, no truncation)
        var full = await sqliteProvider.BuildSqliteCompletionAsync(session.Connection, maxTables: 500, maxColumns: 10_000, CancellationToken.None);
        Assert.Equal(80, full.Tables.Count);
        Assert.Null(full.Truncated);
        Assert.All(full.Tables, t => Assert.Equal(3, t.Columns.Count));

        // Explicit table cap sets Truncated = true
        var capped = await sqliteProvider.BuildSqliteCompletionAsync(session.Connection, maxTables: 25, maxColumns: 10_000, CancellationToken.None);
        Assert.Equal(25, capped.Tables.Count);
        Assert.True(capped.Truncated);

        // Pre-cancelled token aborts immediately
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            sqliteProvider.BuildSqliteCompletionAsync(session.Connection, maxTables: 500, maxColumns: 10_000, cts.Token));
    }

    [Fact]
    public async Task BulkSqliteCompletionDropsPartialTablesAndCompositeFksAndTracksCrossSchemaBudget()
    {
        var mainFile = Path.Combine(_tempDir, "fk-main.sqlite");
        var auxFile = Path.Combine(_tempDir, "fk-aux.sqlite");
        File.WriteAllBytes(mainFile, []);
        File.WriteAllBytes(auxFile, []);
        var src = new DataSourceProfile { Id = "fk-budget", Name = "FK Budget", Driver = "sqlite", File = mainFile, ReadOnly = false };
        _profiles.SaveSources([src]);
        await _sessions.ConnectAsync(src.Id, CancellationToken.None);

        var setup = await _sessions.ExecuteStatementsAsync(src.Id, null, null, null,
        [
            new StatementSlice { Text = "CREATE TABLE a_parent (id1 INTEGER, id2 INTEGER, name TEXT, PRIMARY KEY (id1, id2))" },
            new StatementSlice { Text = "CREATE TABLE b_child (id INTEGER PRIMARY KEY, p1 INTEGER, p2 INTEGER, FOREIGN KEY (p1, p2) REFERENCES a_parent(id1, id2))" },
            new StatementSlice { Text = "CREATE TABLE c_extra (id INTEGER PRIMARY KEY, v1 TEXT, v2 TEXT, v3 TEXT)" },
            new StatementSlice { Text = $"ATTACH DATABASE '{auxFile.Replace("'", "''")}' AS aux" },
            new StatementSlice { Text = "CREATE TABLE aux.aux_parent (id INTEGER PRIMARY KEY, title TEXT)" },
            new StatementSlice { Text = "CREATE TABLE aux.aux_child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES aux_parent(id))" }
        ], 10, 128, null, CancellationToken.None);
        Assert.All(setup, o => Assert.Null(o.Error));

        var session = await _sessions.GetSessionAsync(src.Id, null, CancellationToken.None);
        var provider = (SqliteProvider)session.Provider;

        // 1. Full load across main + attached aux schema includes both schemas' FKs (pragma_foreign_key_list with schema)
        var full = await provider.BuildSqliteCompletionAsync(session.Connection, maxTables: 50, maxColumns: 100, maxFkRows: 100, CancellationToken.None);
        Assert.Null(full.Truncated);
        Assert.Equal(5, full.Tables.Count);
        Assert.Contains(full.ForeignKeys, fk => fk.Schema == "main" && fk.Table == "b_child" && fk.Columns.SequenceEqual(["p1", "p2"]) && fk.RefColumns.SequenceEqual(["id1", "id2"]));
        Assert.Contains(full.ForeignKeys, fk => fk.Schema == "aux" && fk.Table == "aux_child" && fk.RefTable == "aux_parent");

        // 2. Column budget splits b_child in half (a_parent=3 cols, b_child=3 cols -> cap=5):
        //    must set Truncated=true and drop partial b_child instead of returning half a table
        var splitCol = await provider.BuildSqliteCompletionAsync(session.Connection, maxTables: 50, maxColumns: 5, maxFkRows: 100, CancellationToken.None);
        Assert.True(splitCol.Truncated);
        Assert.Single(splitCol.Tables);
        Assert.Equal("a_parent", splitCol.Tables[0].Name);
        Assert.Equal(3, splitCol.Tables[0].Columns.Count);
        Assert.Empty(splitCol.ForeignKeys);

        // 3. FK budget splits 2-column composite FK in half (maxFkRows=1):
        //    must set Truncated=true and drop partial composite FK instead of emitting a fake 1-col FK
        var splitFk = await provider.BuildSqliteCompletionAsync(session.Connection, maxTables: 50, maxColumns: 100, maxFkRows: 1, CancellationToken.None);
        Assert.True(splitFk.Truncated);
        Assert.DoesNotContain(splitFk.ForeignKeys, fk => fk.Table == "b_child");

        // 4. Cross-schema column budget (main has 3+3+4=10 cols; aux has 2+2=4 cols):
        //    maxColumns=10 consumes budget on main and marks Truncated=true because aux still has tables
        var crossSchema = await provider.BuildSqliteCompletionAsync(session.Connection, maxTables: 50, maxColumns: 10, maxFkRows: 100, CancellationToken.None);
        Assert.True(crossSchema.Truncated);
        Assert.Equal(3, crossSchema.Tables.Count);
        Assert.All(crossSchema.Tables, t => Assert.Equal("main", t.Schema));
    }

    [Fact]
    public async Task FastPathRpcSupportsSingleShotExecuteOnlyIfConnectedCompletionAndDefaultPkSort()
    {
        var src = new DataSourceProfile { Id = "fast", Name = "Fast", Driver = "sqlite", File = _dbFile, ReadOnly = false };
        _profiles.SaveSources([src]);
        var rpc = new RpcDispatcher(_profiles, _secrets, _providers, _tunnels, _sessions, _agent);

        // onlyIfConnected returns null without opening a session
        var coldCompletion = await rpc.HandleAsync("invoke", JsonSerializer.SerializeToElement(new
        {
            cmd = "db_completion", args = new { id = "fast", onlyIfConnected = true }
        }), default);
        Assert.Null(coldCompletion);
        Assert.False(_sessions.IsConnected("fast"));

        await _sessions.ConnectAsync("fast", default);

        // Single-shot db_execute with raw text/from/to splits and executes in one RPC
        var setup = await rpc.HandleAsync("invoke", JsonSerializer.SerializeToElement(new
        {
            cmd = "db_execute",
            args = new
            {
                id = "fast",
                text = "CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items VALUES (3, 'c'), (1, 'a'), (2, 'b');",
                from = 0,
                to = 115,
                maxRows = 10,
                perBatchBudget = true
            }
        }), default);
        var outcomes = Assert.IsType<List<ExecutionOutcome>>(setup);
        Assert.Equal(2, outcomes.Count);
        Assert.All(outcomes, o => Assert.Null(o.Error));

        // defaultPrimaryKeySort returns rows sorted by primary key in a single db_table_page RPC
        var pageObj = await rpc.HandleAsync("invoke", JsonSerializer.SerializeToElement(new
        {
            cmd = "db_table_page",
            args = new { id = "fast", schema = "main", table = "items", offset = 0, limit = 10, defaultPrimaryKeySort = true }
        }), default);
        var page = Assert.IsType<TablePageResult>(pageObj);
        Assert.Equal(["1", "2", "3"], page.Result.Rows!.Select(r => r[0] ?? "").ToArray());

        // onlyIfConnected returns completion model when connected
        var warmCompletion = await rpc.HandleAsync("invoke", JsonSerializer.SerializeToElement(new
        {
            cmd = "db_completion", args = new { id = "fast", onlyIfConnected = true }
        }), default);
        Assert.NotNull(warmCompletion);
    }

    [Fact]
    public void ProfileStoreDetectsExternalEditsAndFlushesAsyncHistoryOnDispose()
    {
        var storeDir = Path.Combine(_tempDir, "cache-store");
        using (var store = new ProfileStore(storeDir))
        {
            var s1 = new DataSourceProfile { Id = "a", Name = "First", Driver = "sqlite", File = _dbFile };
            store.SaveSources([s1]);
            Assert.Equal("First", store.FindSource("a")?.Name);

            // Simulate another window updating data-sources.json externally
            var s2 = s1 with { Name = "UpdatedByOtherWindow" };
            var json = JsonSerializer.Serialize(new[] { s2 }, JsonRpcTransport.JsonOptions);
            File.WriteAllText(Path.Combine(storeDir, "data-sources.json"), json);
            Assert.Equal("UpdatedByOtherWindow", store.FindSource("a")?.Name);

            store.AppendHistory("a", ["SELECT 1", "SELECT 2"]);
            Assert.Equal(2, store.GetHistory("a").Count);
        }

        // Reopen store after Dispose to ensure background history was flushed cleanly
        using var reopened = new ProfileStore(storeDir);
        var persisted = reopened.GetHistory("a");
        Assert.Equal(2, persisted.Count);
        Assert.Equal("SELECT 2", persisted[0].Text);
        Assert.Equal("SELECT 1", persisted[1].Text);
    }
}
