namespace VsCodeDb.Server.Protocol;

using System.Text.RegularExpressions;

public sealed class StructuredError : Exception
{
    public string Code { get; }
    public string? Fingerprint { get; }
    public int RpcCode { get; }

    public StructuredError(string code, string message, int rpcCode = -32000, Exception? inner = null, string? fingerprint = null)
        : base(Sanitize(message), inner)
    {
        Fingerprint = fingerprint;
        Code = code;
        RpcCode = rpcCode;
    }

    private static readonly Regex SecretPattern = new(
        @"(?i)(password|pwd|secret|passphrase|token)\s*=\s*[^;,\s]+",
        RegexOptions.Compiled);

    public static string Sanitize(string? message)
    {
        if (string.IsNullOrWhiteSpace(message)) return "Database engine error.";
        var cleaned = SecretPattern.Replace(message, "$1=***");
        if (cleaned.Length > 4000) cleaned = cleaned[..4000] + "…";
        return cleaned;
    }
}
