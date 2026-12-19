namespace VsCodeDb.Server.Protocol;

using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

/// <summary>
/// High-performance JSON-RPC 2.0 over stdio transport using Content-Length framing.
/// Zero third-party dependencies; supports concurrent request handling and bounded frames.
/// </summary>
public sealed class JsonRpcTransport : IDisposable
{
    private const int MaxHeaderBytes = 8192;
    private const int MaxFrameBytes = 48 * 1024 * 1024;

    public static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = false
    };

    private readonly Stream _input;
    private readonly Stream _output;
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly Func<string, JsonElement?, CancellationToken, Task<object?>> _handler;

    public JsonRpcTransport(
        Stream input,
        Stream output,
        Func<string, JsonElement?, CancellationToken, Task<object?>> handler)
    {
        _input = input;
        _output = output;
        _handler = handler;
    }

    public async Task RunAsync(CancellationToken ct)
    {
        var inflight = new List<Task>();
        var inflightLock = new object();

        try
        {
            while (!ct.IsCancellationRequested)
            {
                var payload = await ReadFrameAsync(ct).ConfigureAwait(false);
                if (payload is null) break; // EOF

                var task = Task.Run(() => ProcessMessageAsync(payload, ct), ct);
                lock (inflightLock)
                {
                    inflight.Add(task);
                }
                _ = task.ContinueWith(t =>
                {
                    lock (inflightLock)
                    {
                        inflight.Remove(t);
                    }
                }, TaskScheduler.Default);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Normal shutdown.
        }
        catch (EndOfStreamException)
        {
            // Peer closed stdin.
        }

        Task[] remaining;
        lock (inflightLock)
        {
            remaining = [.. inflight];
        }
        if (remaining.Length > 0)
        {
            try
            {
                await Task.WhenAll(remaining).WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch
            {
                // Best-effort drain.
            }
        }
    }

    private async Task ProcessMessageAsync(byte[] payload, CancellationToken ct)
    {
        JsonElement? id = null;
        try
        {
            using var doc = JsonDocument.Parse(payload);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                await WriteErrorAsync(null, -32600, "Invalid JSON-RPC request object.", null, ct).ConfigureAwait(false);
                return;
            }

            if (root.TryGetProperty("id", out var idProp))
            {
                id = idProp.Clone();
            }

            if (!root.TryGetProperty("method", out var methodProp) || methodProp.ValueKind != JsonValueKind.String)
            {
                if (id.HasValue)
                {
                    await WriteErrorAsync(id, -32600, "Missing JSON-RPC method.", null, ct).ConfigureAwait(false);
                }
                return;
            }

            var method = methodProp.GetString()!;
            JsonElement? parameters = root.TryGetProperty("params", out var paramsProp) ? paramsProp.Clone() : null;

            var result = await _handler(method, parameters, ct).ConfigureAwait(false);

            if (id.HasValue)
            {
                await WriteResultAsync(id.Value, result, ct).ConfigureAwait(false);
            }
        }
        catch (StructuredError se)
        {
            if (id.HasValue)
            {
                await WriteErrorAsync(id, se.RpcCode, se.Message, new { code = se.Code }, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException)
        {
            if (id.HasValue)
            {
                await WriteErrorAsync(id, -32001, "Query was cancelled.", new { code = "CANCELLED" }, ct).ConfigureAwait(false);
            }
        }
        catch (Exception ex)
        {
            if (id.HasValue)
            {
                await WriteErrorAsync(id, -32000, StructuredError.Sanitize(ex.Message), new { code = "INTERNAL_ERROR" }, ct).ConfigureAwait(false);
            }
        }
    }

    private async Task<byte[]?> ReadFrameAsync(CancellationToken ct)
    {
        var headerBuf = new List<byte>(128);
        var single = new byte[1];
        var matched = 0;

        while (true)
        {
            var n = await _input.ReadAsync(single.AsMemory(0, 1), ct).ConfigureAwait(false);
            if (n == 0)
            {
                if (headerBuf.Count == 0) return null;
                throw new EndOfStreamException();
            }

            var b = single[0];
            headerBuf.Add(b);
            if (headerBuf.Count > MaxHeaderBytes)
            {
                throw new InvalidDataException("JSON-RPC header exceeds safe size limit.");
            }

            matched = (matched, b) switch
            {
                (0, (byte)'\r') => 1,
                (1, (byte)'\n') => 2,
                (2, (byte)'\r') => 3,
                (3, (byte)'\n') => 4,
                (_, (byte)'\r') => 1,
                _ => 0
            };

            if (matched == 4) break;
        }

        var headerText = Encoding.ASCII.GetString(headerBuf.ToArray(), 0, headerBuf.Count - 4);
        int contentLength = -1;
        foreach (var rawLine in headerText.Split("\r\n"))
        {
            var colon = rawLine.IndexOf(':');
            if (colon <= 0) continue;
            var name = rawLine[..colon].Trim();
            if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
            {
                var value = rawLine[(colon + 1)..].Trim();
                if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out contentLength))
                {
                    throw new InvalidDataException("Invalid Content-Length header.");
                }
            }
        }

        if (contentLength <= 0 || contentLength > MaxFrameBytes)
        {
            throw new InvalidDataException($"Frame Content-Length {contentLength} is out of safe bounds.");
        }

        var body = new byte[contentLength];
        var read = 0;
        while (read < contentLength)
        {
            var chunk = await _input.ReadAsync(body.AsMemory(read, contentLength - read), ct).ConfigureAwait(false);
            if (chunk == 0) throw new EndOfStreamException();
            read += chunk;
        }

        return body;
    }

    private async Task WriteResultAsync(JsonElement id, object? result, CancellationToken ct)
    {
        var envelope = new JsonObject
        {
            ["jsonrpc"] = "2.0",
            ["id"] = JsonNode.Parse(id.GetRawText()),
            ["result"] = result is null ? null : JsonSerializer.SerializeToNode(result, JsonOptions)
        };
        await WriteFrameAsync(JsonSerializer.SerializeToUtf8Bytes(envelope, JsonOptions), ct).ConfigureAwait(false);
    }

    private async Task WriteErrorAsync(JsonElement? id, int code, string message, object? data, CancellationToken ct)
    {
        var err = new JsonObject
        {
            ["code"] = code,
            ["message"] = message
        };
        if (data is not null)
        {
            err["data"] = JsonSerializer.SerializeToNode(data, JsonOptions);
        }

        var envelope = new JsonObject
        {
            ["jsonrpc"] = "2.0",
            ["id"] = id.HasValue ? JsonNode.Parse(id.Value.GetRawText()) : null,
            ["error"] = err
        };
        await WriteFrameAsync(JsonSerializer.SerializeToUtf8Bytes(envelope, JsonOptions), ct).ConfigureAwait(false);
    }

    private async Task WriteFrameAsync(byte[] body, CancellationToken ct)
    {
        if (body.Length > MaxFrameBytes)
        {
            throw new StructuredError("RESULT_TOO_LARGE", "Result exceeds the 48 MiB transport limit. Use fewer rows or select fewer columns.");
        }

        var header = Encoding.ASCII.GetBytes($"Content-Length: {body.Length}\r\n\r\n");
        await _writeLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await _output.WriteAsync(header, ct).ConfigureAwait(false);
            await _output.WriteAsync(body, ct).ConfigureAwait(false);
            await _output.FlushAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            _writeLock.Release();
        }
    }

    public void Dispose()
    {
        _writeLock.Dispose();
    }
}
