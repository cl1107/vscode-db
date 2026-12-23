namespace VsCodeDb.Server.Protocol;

using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

/// <summary>
/// High-performance JSON-RPC 2.0 over stdio transport using Content-Length framing.
/// Uses buffered reads and pooled single-write frames to minimize syscalls and allocations.
/// </summary>
public sealed class JsonRpcTransport : IDisposable
{
    private const int MaxHeaderBytes = 8192;
    private const int MaxFrameBytes = 48 * 1024 * 1024;
    private const int ReadBufferSize = 64 * 1024;

    private static ReadOnlySpan<byte> HeaderDelimiter => "\r\n\r\n"u8;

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

    private readonly byte[] _readBuf = new byte[ReadBufferSize];
    private int _readPos;
    private int _readLen;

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

                // Dispatch registers cancellation synchronously before the next frame.
                var task = ProcessMessageAsync(payload, ct);
                if (!task.IsCompleted)
                {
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
                await WriteErrorAsync(id, se.RpcCode, se.Message, new { code = se.Code, fingerprint = se.Fingerprint }, ct).ConfigureAwait(false);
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
        int headerStart = _readPos;
        int contentLength;

        while (true)
        {
            var available = _readBuf.AsSpan(_readPos, _readLen - _readPos);
            var delimIdx = available.IndexOf(HeaderDelimiter);
            if (delimIdx >= 0)
            {
                if (delimIdx + 4 > MaxHeaderBytes)
                    throw new InvalidDataException("JSON-RPC header exceeds safe size limit.");

                contentLength = ParseContentLength(available[..delimIdx]);
                _readPos += delimIdx + 4;
                break;
            }

            if (available.Length >= MaxHeaderBytes)
                throw new InvalidDataException("JSON-RPC header exceeds safe size limit.");

            // Compact unread bytes to the start of the buffer before reading more.
            if (_readPos > 0)
            {
                var remaining = _readLen - _readPos;
                if (remaining > 0)
                {
                    Buffer.BlockCopy(_readBuf, _readPos, _readBuf, 0, remaining);
                }
                _readPos = 0;
                _readLen = remaining;
            }

            var n = await _input.ReadAsync(_readBuf.AsMemory(_readLen, _readBuf.Length - _readLen), ct).ConfigureAwait(false);
            if (n == 0)
            {
                if (_readLen == 0) return null;
                throw new EndOfStreamException();
            }
            _readLen += n;
            headerStart = 0;
            _ = headerStart;
        }

        if (contentLength <= 0 || contentLength > MaxFrameBytes)
        {
            throw new InvalidDataException($"Frame Content-Length {contentLength} is out of safe bounds.");
        }

        var body = new byte[contentLength];
        var read = 0;

        // Drain any body bytes already present in the read buffer.
        var buffered = _readLen - _readPos;
        if (buffered > 0)
        {
            var take = Math.Min(buffered, contentLength);
            Buffer.BlockCopy(_readBuf, _readPos, body, 0, take);
            _readPos += take;
            read += take;
            if (_readPos == _readLen)
            {
                _readPos = 0;
                _readLen = 0;
            }
        }

        while (read < contentLength)
        {
            var chunk = await _input.ReadAsync(body.AsMemory(read, contentLength - read), ct).ConfigureAwait(false);
            if (chunk == 0) throw new EndOfStreamException();
            read += chunk;
        }

        return body;
    }

    private static int ParseContentLength(ReadOnlySpan<byte> headerBytes)
    {
        var headerText = Encoding.ASCII.GetString(headerBytes);
        int contentLength = -1;
        foreach (var rawLine in headerText.Split("\r\n"))
        {
            var colon = rawLine.IndexOf(':');
            if (colon <= 0) continue;
            var name = rawLine.AsSpan(0, colon).Trim();
            if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
            {
                var value = rawLine.AsSpan(colon + 1).Trim();
                if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out contentLength))
                {
                    throw new InvalidDataException("Invalid Content-Length header.");
                }
            }
        }
        return contentLength;
    }

    private async Task WriteResultAsync(JsonElement id, object? result, CancellationToken ct)
    {
        var buffer = new ArrayBufferWriter<byte>(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc"u8, "2.0"u8);
            writer.WritePropertyName("id"u8);
            id.WriteTo(writer);
            writer.WritePropertyName("result"u8);
            JsonSerializer.Serialize(writer, result, result?.GetType() ?? typeof(object), JsonOptions);
            writer.WriteEndObject();
        }
        await WriteFrameAsync(buffer.WrittenMemory, ct).ConfigureAwait(false);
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

    private async Task WriteFrameAsync(ReadOnlyMemory<byte> body, CancellationToken ct)
    {
        if (body.Length > MaxFrameBytes)
        {
            throw new StructuredError("RESULT_TOO_LARGE", "Result exceeds the 48 MiB transport limit. Use fewer rows or select fewer columns.");
        }

        Span<byte> headerBuf = stackalloc byte[64];
        var headerLen = Encoding.ASCII.GetBytes($"Content-Length: {body.Length}\r\n\r\n", headerBuf);
        var totalLen = headerLen + body.Length;
        var rented = ArrayPool<byte>.Shared.Rent(totalLen);
        try
        {
            headerBuf[..headerLen].CopyTo(rented);
            body.Span.CopyTo(rented.AsSpan(headerLen));

            await _writeLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                await _output.WriteAsync(rented.AsMemory(0, totalLen), ct).ConfigureAwait(false);
                await _output.FlushAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                _writeLock.Release();
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    public void Dispose()
    {
        _writeLock.Dispose();
    }
}
