namespace VsCodeDb.Server.Protocol;

using System.Text.Json.Serialization;

public sealed record SshConfig
{
    [JsonPropertyName("enabled")] public bool Enabled { get; init; }
    [JsonPropertyName("host")] public string Host { get; init; } = "";
    [JsonPropertyName("port")] public int? Port { get; init; }
    [JsonPropertyName("user")] public string User { get; init; } = "";
    [JsonPropertyName("auth")] public string Auth { get; init; } = "openSsh";
    [JsonPropertyName("keyFile")] public string KeyFile { get; init; } = "";
}

public sealed record SourceOptions
{
    [JsonPropertyName("transaction")] public string? Transaction { get; init; }
    [JsonPropertyName("defaultSchema")] public string? DefaultSchema { get; init; }
}

public sealed record DataSourceProfile
{
    [JsonPropertyName("id")] public string Id { get; init; } = "";
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("driver")] public string Driver { get; init; } = "";
    [JsonPropertyName("readOnly")] public bool ReadOnly { get; init; }
    [JsonPropertyName("color")] public string? Color { get; init; }
    [JsonPropertyName("comment")] public string? Comment { get; init; }
    [JsonPropertyName("file")] public string? File { get; init; }
    [JsonPropertyName("host")] public string? Host { get; init; }
    [JsonPropertyName("port")] public int? Port { get; init; }
    [JsonPropertyName("database")] public string? Database { get; init; }
    [JsonPropertyName("user")] public string? User { get; init; }
    [JsonPropertyName("ssl")] public string? Ssl { get; init; }
    [JsonPropertyName("ssh")] public SshConfig? Ssh { get; init; }
    [JsonPropertyName("options")] public SourceOptions? Options { get; init; }
}

public sealed record SourceFolder
{
    [JsonPropertyName("id")] public string Id { get; init; } = "";
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("order")] public int Order { get; init; }
    [JsonPropertyName("sources")] public List<string> Sources { get; init; } = [];
}

public sealed record HistoryEntry
{
    [JsonPropertyName("text")] public string Text { get; init; } = "";
    [JsonPropertyName("time")] public long Time { get; init; }
}

public sealed record StatementSlice
{
    [JsonPropertyName("text")] public string Text { get; init; } = "";
    [JsonPropertyName("from")] public int From { get; init; }
    [JsonPropertyName("to")] public int To { get; init; }
}

public sealed record ColumnMeta
{
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("typeName")] public string TypeName { get; init; } = "";
}

public sealed record CutCell
{
    [JsonPropertyName("row")] public int Row { get; init; }
    [JsonPropertyName("column")] public int Column { get; init; }
    [JsonPropertyName("length")] public int Length { get; init; }
}

public sealed record QueryResultPayload
{
    [JsonIgnore] public long EstimatedBytes { get; init; } = 128;
    [JsonPropertyName("columns")] public List<ColumnMeta>? Columns { get; init; }
    [JsonPropertyName("rows")] public List<List<string?>>? Rows { get; init; }
    [JsonPropertyName("hasMore")] public bool? HasMore { get; init; }
    [JsonPropertyName("truncated")] public List<CutCell>? Truncated { get; init; }
    [JsonPropertyName("affected")] public long? Affected { get; init; }
    [JsonPropertyName("elapsedMs")] public long ElapsedMs { get; init; }
}

public sealed record ExecutionOutcome
{
    [JsonPropertyName("statement")] public StatementSlice Statement { get; init; } = new();
    [JsonPropertyName("result")] public QueryResultPayload? Result { get; init; }
    [JsonPropertyName("error")] public string? Error { get; init; }
}

public sealed record DetailColumn
{
    public bool? Generated { get; init; }
    public bool? AutoIncrement { get; init; }
    public bool? MutationKey { get; init; }
    [JsonIgnore] public string? GenerationSql { get; init; }
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("dataType")] public string DataType { get; init; } = "";
    [JsonPropertyName("nullable")] public bool Nullable { get; init; }
    [JsonPropertyName("default")] public string? Default { get; init; }
    [JsonPropertyName("primaryKey")] public bool PrimaryKey { get; init; }
    [JsonPropertyName("comment")] public string? Comment { get; init; }
}

public sealed record DetailIndex
{
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("unique")] public bool Unique { get; init; }
    [JsonPropertyName("incomplete")] public bool Incomplete { get; init; }
    [JsonPropertyName("columns")] public List<string> Columns { get; init; } = [];
    [JsonPropertyName("key")] public string? Key { get; init; }
}

public sealed record ForeignKeyMeta
{
    [JsonPropertyName("schema")] public string Schema { get; init; } = "";
    [JsonPropertyName("table")] public string Table { get; init; } = "";
    [JsonPropertyName("columns")] public List<string> Columns { get; init; } = [];
    [JsonPropertyName("refSchema")] public string RefSchema { get; init; } = "";
    [JsonPropertyName("refTable")] public string RefTable { get; init; } = "";
    [JsonPropertyName("refColumns")] public List<string> RefColumns { get; init; } = [];
}

public sealed record TriggerMeta
{
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("timing")] public string Timing { get; init; } = "";
    [JsonPropertyName("events")] public string Events { get; init; } = "";
}

public sealed record TableDetails
{
    [JsonPropertyName("engine")] public string? Engine { get; init; }
    [JsonPropertyName("comment")] public string? Comment { get; init; }
    [JsonPropertyName("columns")] public List<DetailColumn> Columns { get; init; } = [];
    [JsonPropertyName("indexes")] public List<DetailIndex> Indexes { get; init; } = [];
    [JsonPropertyName("foreignKeys")] public List<ForeignKeyMeta> ForeignKeys { get; init; } = [];
    [JsonPropertyName("triggers")] public List<TriggerMeta> Triggers { get; init; } = [];
}

public sealed record TableSummary
{
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("kind")] public string Kind { get; init; } = "table";
}

public sealed record GrantMeta
{
    [JsonPropertyName("grantee")] public string Grantee { get; init; } = "";
    [JsonPropertyName("grantor")] public string? Grantor { get; init; }
    [JsonPropertyName("privilege")] public string Privilege { get; init; } = "";
    [JsonPropertyName("grantable")] public bool Grantable { get; init; }
}

public sealed record RoutineMeta
{
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("kind")] public string Kind { get; init; } = "function";
    [JsonPropertyName("arguments")] public string Arguments { get; init; } = "";
    [JsonPropertyName("returns")] public string Returns { get; init; } = "";
}

public sealed record NamedObjectMeta
{
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("dataType")] public string DataType { get; init; } = "";
}

public sealed record SchemaObjects
{
    [JsonPropertyName("routines")] public List<RoutineMeta> Routines { get; init; } = [];
    [JsonPropertyName("packages")] public List<NamedObjectMeta> Packages { get; init; } = [];
    [JsonPropertyName("sequences")] public List<NamedObjectMeta> Sequences { get; init; } = [];
}

public sealed record CompletionColumn
{
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("dataType")] public string DataType { get; init; } = "";
    [JsonPropertyName("nullable")] public bool Nullable { get; init; }
    [JsonPropertyName("primaryKey")] public bool PrimaryKey { get; init; }
    [JsonPropertyName("hasDefault")] public bool HasDefault { get; init; }
}

public sealed record CompletionTable
{
    [JsonPropertyName("schema")] public string Schema { get; init; } = "";
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("kind")] public string Kind { get; init; } = "table";
    [JsonPropertyName("columns")] public List<CompletionColumn> Columns { get; init; } = [];
}

public sealed record CompletionModel
{
    [JsonPropertyName("defaultSchema")] public string DefaultSchema { get; init; } = "";
    [JsonPropertyName("tables")] public List<CompletionTable> Tables { get; init; } = [];
    [JsonPropertyName("foreignKeys")] public List<ForeignKeyMeta> ForeignKeys { get; init; } = [];
    [JsonPropertyName("truncated")] public bool? Truncated { get; init; }
}

public sealed record PlanProperty
{
    [JsonPropertyName("name")] public string Name { get; init; } = "";
    [JsonPropertyName("value")] public string Value { get; init; } = "";
}

public sealed record PlanNode
{
    [JsonPropertyName("parent")] public int? Parent { get; init; }
    [JsonPropertyName("operation")] public string Operation { get; init; } = "";
    [JsonPropertyName("params")] public string Params { get; init; } = "";
    [JsonPropertyName("properties")] public List<PlanProperty> Properties { get; init; } = [];
}

public sealed record SortSpec
{
    [JsonPropertyName("column")] public string Column { get; init; } = "";
    [JsonPropertyName("descending")] public bool Descending { get; init; }
}

public sealed record TablePageResult
{
    [JsonPropertyName("result")] public QueryResultPayload Result { get; init; } = new();
    [JsonPropertyName("details")] public TableDetails Details { get; init; } = new();
    [JsonPropertyName("offset")] public int Offset { get; init; }
}

public sealed record KeyPairValue
{
    [JsonPropertyName("column")] public string Column { get; init; } = "";
    [JsonPropertyName("value")] public string? Value { get; init; }
}

public sealed record CellValuePair
{
    [JsonPropertyName("column")] public string Column { get; init; } = "";
    [JsonPropertyName("value")] public string? Value { get; init; }
}

public sealed record TableEdit
{
    [JsonPropertyName("kind")] public string Kind { get; init; } = "";
    [JsonPropertyName("key")] public List<KeyPairValue>? Key { get; init; }
    [JsonPropertyName("values")] public List<CellValuePair>? Values { get; init; }
}

public sealed record DatabasesResult
{
    [JsonPropertyName("current")] public string Current { get; init; } = "";
    [JsonPropertyName("names")] public List<string> Names { get; init; } = [];
}
