namespace VsCodeDb.Server.Sql;

using VsCodeDb.Server.Protocol;

/// <summary>
/// Dialect-aware SQL statement splitter operating on UTF-16 offsets (matching VS Code / JS indices).
/// Handles quotes, comments, PostgreSQL dollar-quoting, MySQL backslash escapes &amp; hash comments,
/// SQL Server bracket identifiers &amp; GO batch separators, and Oracle q/Q-quotes &amp; PL/SQL blocks.
/// </summary>
public static class SqlSplitter
{
    public static List<StatementSlice> Split(string text, string driver, int from, int to)
    {
        if (string.IsNullOrEmpty(text)) return [];

        from = Math.Clamp(from, 0, text.Length);
        to = Math.Clamp(to, 0, text.Length);
        if (to < from) (from, to) = (to, from);

        if (from < to)
        {
            var selected = text[from..to];
            var slices = SplitAll(selected, driver);
            return slices.Select(s => new StatementSlice
            {
                Text = s.Text,
                From = s.From + from,
                To = s.To + from
            }).ToList();
        }

        // Caret mode (from == to): find the statement enclosing or immediately adjacent to the caret.
        var all = SplitAll(text, driver);
        if (all.Count == 0) return [];

        foreach (var s in all)
        {
            if (from >= s.From && from <= s.To) return [s];
        }

        StatementSlice? before = null;
        StatementSlice? after = null;
        foreach (var s in all)
        {
            if (s.To < from) before = s;
            else if (after is null && s.From > from) after = s;
        }

        if (before is not null)
        {
            var between = text[before.To..from];
            if (!between.Contains('\n') && between.Trim() is "" or ";")
            {
                return [before];
            }
        }

        return after is not null ? [after] : before is not null ? [before] : [];
    }

    public static List<StatementSlice> SplitAll(string text, string driver)
    {
        var results = new List<StatementSlice>();
        if (string.IsNullOrWhiteSpace(text)) return results;

        bool backslashEscape = driver is "mysql" or "clickhouse";
        bool hashComments = driver is "mysql";
        bool dollarQuoting = driver is "postgres";
        bool nestedBlockComments = driver is "postgres";
        bool bracketIdents = driver is "sqlServer" or "sqlite";
        bool goBatch = driver is "sqlServer";
        bool oracleMode = driver is "oracle";

        int len = text.Length;
        int i = 0;
        int stmtStart = 0;

        // Oracle PL/SQL state for the current statement
        var blockStack = new Stack<string>();
        bool isPlsqlStmt = false;
        bool seenPlsqlBegin = false;
        var headerWords = new List<string>(6);

        void ResetStatementState(int nextStart)
        {
            stmtStart = nextStart;
            blockStack.Clear();
            isPlsqlStmt = false;
            seenPlsqlBegin = false;
            headerWords.Clear();
        }

        void Emit(int endExclusive)
        {
            var raw = TrimSpan(text, stmtStart, endExclusive, out int trimmedStart, out int trimmedEnd);
            if (!string.IsNullOrEmpty(raw))
            {
                results.Add(new StatementSlice
                {
                    Text = raw,
                    From = trimmedStart,
                    To = trimmedEnd
                });
            }
        }

        while (i < len)
        {
            char c = text[i];

            // Line comment --
            if (c == '-' && i + 1 < len && text[i + 1] == '-' &&
                (driver != "mysql" || i + 2 == len || char.IsWhiteSpace(text[i + 2]) || char.IsControl(text[i + 2])))
            {
                i += 2;
                while (i < len && text[i] != '\n') i++;
                continue;
            }

            // MySQL # line comment
            if (hashComments && c == '#')
            {
                i++;
                while (i < len && text[i] != '\n') i++;
                continue;
            }

            // Block comment /* ... */
            if (c == '/' && i + 1 < len && text[i + 1] == '*')
            {
                i += 2;
                int depth = 1;
                while (i < len && depth > 0)
                {
                    if (nestedBlockComments && text[i] == '/' && i + 1 < len && text[i + 1] == '*')
                    {
                        depth++;
                        i += 2;
                    }
                    else if (text[i] == '*' && i + 1 < len && text[i + 1] == '/')
                    {
                        depth--;
                        i += 2;
                    }
                    else i++;
                }
                continue;
            }

            // Oracle q/Q alternative quoting: q'[...]', Q'{...}', q'!...!', etc.
            if (oracleMode && (c == 'q' || c == 'Q') && i + 2 < len && text[i + 1] == '\'' &&
                (i == 0 || !IsIdentChar(text[i - 1])))
            {
                char openDelim = text[i + 2];
                if (!char.IsWhiteSpace(openDelim))
                {
                    char closeDelim = openDelim switch
                    {
                        '[' => ']',
                        '(' => ')',
                        '{' => '}',
                        '<' => '>',
                        _ => openDelim
                    };
                    i += 3;
                    while (i < len)
                    {
                        if (text[i] == closeDelim && i + 1 < len && text[i + 1] == '\'')
                        {
                            i += 2;
                            break;
                        }
                        i++;
                    }
                    continue;
                }
            }

            // PostgreSQL only enables backslash escapes in E-prefixed literals.
            var escapedLiteral = backslashEscape || (dollarQuoting && i > 0 &&
                text[i - 1] is 'e' or 'E' && (i == 1 || !IsIdentChar(text[i - 2])));
            if (c == '\'')
            {
                i++;
                while (i < len)
                {
                    if (escapedLiteral && text[i] == '\\' && i + 1 < len)
                    {
                        i += 2;
                        continue;
                    }
                    if (text[i] == '\'')
                    {
                        if (i + 1 < len && text[i + 1] == '\'')
                        {
                            i += 2;
                            continue;
                        }
                        i++;
                        break;
                    }
                    i++;
                }
                continue;
            }

            // Double-quoted identifier / string
            if (c == '"')
            {
                i++;
                while (i < len)
                {
                    if (text[i] == '"')
                    {
                        if (i + 1 < len && text[i + 1] == '"')
                        {
                            i += 2;
                            continue;
                        }
                        i++;
                        break;
                    }
                    i++;
                }
                continue;
            }

            // Backtick identifier
            if (c == '`')
            {
                i++;
                while (i < len)
                {
                    if (text[i] == '`')
                    {
                        if (i + 1 < len && text[i + 1] == '`')
                        {
                            i += 2;
                            continue;
                        }
                        i++;
                        break;
                    }
                    i++;
                }
                continue;
            }

            // SQL Server [bracket] identifier
            if (bracketIdents && c == '[')
            {
                i++;
                while (i < len)
                {
                    if (text[i] == ']')
                    {
                        if (i + 1 < len && text[i + 1] == ']')
                        {
                            i += 2;
                            continue;
                        }
                        i++;
                        break;
                    }
                    i++;
                }
                continue;
            }

            // PostgreSQL $tag$...$tag$
            if (dollarQuoting && c == '$')
            {
                int tagEnd = i + 1;
                while (tagEnd < len && (char.IsLetterOrDigit(text[tagEnd]) || text[tagEnd] == '_')) tagEnd++;
                if (tagEnd < len && text[tagEnd] == '$')
                {
                    var tag = text[i..(tagEnd + 1)];
                    var closeIdx = text.IndexOf(tag, tagEnd + 1, StringComparison.Ordinal);
                    if (closeIdx >= 0)
                    {
                        i = closeIdx + tag.Length;
                        continue;
                    }
                }
            }

            // SQL Server GO on its own line
            if (goBatch && (i == 0 || text[i - 1] == '\n') && IsLineKeyword(text, i, "GO", out int lineEnd))
            {
                Emit(i);
                i = lineEnd;
                ResetStatementState(i);
                continue;
            }

            // Oracle PL/SQL block & standalone '/' terminator
            if (oracleMode)
            {
                if ((i == 0 || text[i - 1] == '\n') && IsStandaloneSlash(text, i, out int slashEnd))
                {
                    Emit(i);
                    i = slashEnd;
                    ResetStatementState(i);
                    continue;
                }

                if (char.IsLetter(c) && (i == 0 || !IsIdentChar(text[i - 1])))
                {
                    int wordEnd = i;
                    while (wordEnd < len && IsIdentChar(text[wordEnd])) wordEnd++;
                    var word = text[i..wordEnd].ToUpperInvariant();

                    if (headerWords.Count < 6)
                    {
                        headerWords.Add(word);
                        if (!isPlsqlStmt && IsPlsqlHeader(headerWords))
                        {
                            isPlsqlStmt = true;
                        }
                    }

                    if (word == "BEGIN")
                    {
                        isPlsqlStmt = true;
                        seenPlsqlBegin = true;
                        blockStack.Push("BEGIN");
                    }
                    else if (word == "CASE")
                    {
                        blockStack.Push("CASE");
                    }
                    else if (word == "IF" && (isPlsqlStmt || blockStack.Count > 0))
                    {
                        blockStack.Push("IF");
                    }
                    else if (word == "LOOP" && (isPlsqlStmt || blockStack.Count > 0))
                    {
                        blockStack.Push("LOOP");
                    }
                    else if (word == "END")
                    {
                        var nextWord = PeekNextWord(text, wordEnd, out int afterNextWord);
                        if (nextWord is "IF" or "LOOP" or "CASE")
                        {
                            // Consume END IF / END LOOP / END CASE together so IF/LOOP/CASE won't re-push.
                            if (blockStack.Count > 0 && blockStack.Peek() == nextWord)
                            {
                                blockStack.Pop();
                            }
                            i = afterNextWord;
                            continue;
                        }
                        if (blockStack.Count > 0)
                        {
                            // Pop CASE (for SQL CASE WHEN ... END expression) or BEGIN.
                            blockStack.Pop();
                        }
                    }

                    i = wordEnd;
                    continue;
                }
            }

            // Semicolon terminator
            if (c == ';')
            {
                // Let SQLite decide whether END closes a trigger or a CASE expression.
                if (driver == "sqlite" && !SqliteBoundary.Complete(text[stmtStart..(i + 1)]))
                {
                    i++;
                    continue;
                }
                if (!oracleMode)
                {
                    Emit(i);
                    i++;
                    ResetStatementState(i);
                    continue;
                }

                if (!isPlsqlStmt)
                {
                    // Plain Oracle SQL: exclude trailing ';' (Oracle rejects trailing ';' on plain SQL).
                    Emit(i);
                    i++;
                    ResetStatementState(i);
                    continue;
                }

                // PL/SQL statement: only terminate once BEGIN has been seen and all nested blocks are closed.
                if (seenPlsqlBegin && blockStack.Count == 0)
                {
                    // Retain the closing ';' required by Oracle PL/SQL execution (e.g. "END;").
                    Emit(i + 1);
                    i++;
                    // If followed immediately by a standalone '/' line, consume that '/' cleanly.
                    int probe = i;
                    while (probe < len && (text[probe] == ' ' || text[probe] == '\t' || text[probe] == '\r')) probe++;
                    if (probe < len && text[probe] == '\n' && probe + 1 < len && IsStandaloneSlash(text, probe + 1, out int afterSlash))
                    {
                        i = afterSlash;
                    }
                    ResetStatementState(i);
                    continue;
                }
            }

            i++;
        }

        if (stmtStart < len)
        {
            Emit(len);
        }

        return results;
    }

    private static class SqliteBoundary
    {
        static SqliteBoundary() => SQLitePCL.Batteries_V2.Init();
        internal static bool Complete(string sql) => SQLitePCL.raw.sqlite3_complete(sql) != 0;
    }

    private static bool IsPlsqlHeader(List<string> words)
    {
        if (words.Count == 0) return false;
        if (words[0] is "DECLARE" or "BEGIN") return true;
        if (words[0] == "CREATE")
        {
            foreach (var w in words.Skip(1))
            {
                if (w is "PROCEDURE" or "FUNCTION" or "TRIGGER" or "PACKAGE" or "TYPE") return true;
                if (w is "TABLE" or "VIEW" or "INDEX" or "SEQUENCE" or "SYNONYM" or "USER" or "ROLE" or "MATERIALIZED") return false;
            }
        }
        return false;
    }

    private static string? PeekNextWord(string text, int start, out int wordEnd)
    {
        int i = start;
        int len = text.Length;
        while (i < len)
        {
            while (i < len && char.IsWhiteSpace(text[i])) i++;
            if (i + 1 < len && text[i] == '-' && text[i + 1] == '-')
            {
                i += 2;
                while (i < len && text[i] != '\n') i++;
                continue;
            }
            if (i + 1 < len && text[i] == '/' && text[i + 1] == '*')
            {
                i += 2;
                while (i + 1 < len && !(text[i] == '*' && text[i + 1] == '/')) i++;
                i = Math.Min(len, i + 2);
                continue;
            }
            break;
        }
        if (i < len && char.IsLetter(text[i]))
        {
            int end = i;
            while (end < len && IsIdentChar(text[end])) end++;
            wordEnd = end;
            return text[i..end].ToUpperInvariant();
        }
        wordEnd = start;
        return null;
    }

    private static bool IsIdentChar(char c) => char.IsLetterOrDigit(c) || c == '_' || c == '$';

    private static bool IsLineKeyword(string text, int start, string keyword, out int nextIndex)
    {
        int i = start;
        while (i < text.Length && (text[i] == ' ' || text[i] == '\t' || text[i] == '\r')) i++;
        if (i + keyword.Length <= text.Length &&
            text.AsSpan(i, keyword.Length).Equals(keyword.AsSpan(), StringComparison.OrdinalIgnoreCase))
        {
            int after = i + keyword.Length;
            while (after < text.Length && (text[after] == ' ' || text[after] == '\t' || text[after] == '\r')) after++;
            if (after == text.Length || text[after] == '\n')
            {
                nextIndex = after < text.Length ? after + 1 : after;
                return true;
            }
        }
        nextIndex = start;
        return false;
    }

    private static bool IsStandaloneSlash(string text, int start, out int nextIndex)
    {
        int i = start;
        while (i < text.Length && (text[i] == ' ' || text[i] == '\t' || text[i] == '\r')) i++;
        if (i < text.Length && text[i] == '/')
        {
            int after = i + 1;
            while (after < text.Length && (text[after] == ' ' || text[after] == '\t' || text[after] == '\r')) after++;
            if (after == text.Length || text[after] == '\n')
            {
                nextIndex = after < text.Length ? after + 1 : after;
                return true;
            }
        }
        nextIndex = start;
        return false;
    }

    private static string TrimSpan(string text, int start, int end, out int trimmedStart, out int trimmedEnd)
    {
        trimmedStart = start;
        trimmedEnd = end;
        while (trimmedStart < trimmedEnd)
        {
            while (trimmedStart < trimmedEnd && char.IsWhiteSpace(text[trimmedStart])) trimmedStart++;
            if (trimmedStart + 1 < trimmedEnd && text[trimmedStart] == '-' && text[trimmedStart + 1] == '-')
            {
                trimmedStart += 2;
                while (trimmedStart < trimmedEnd && text[trimmedStart] != '\n') trimmedStart++;
                continue;
            }
            if (trimmedStart + 1 < trimmedEnd && text[trimmedStart] == '/' && text[trimmedStart + 1] == '*')
            {
                trimmedStart += 2;
                int depth = 1;
                while (trimmedStart < trimmedEnd && depth > 0)
                {
                    if (trimmedStart + 1 < trimmedEnd && text[trimmedStart] == '/' && text[trimmedStart + 1] == '*')
                    {
                        depth++;
                        trimmedStart += 2;
                    }
                    else if (trimmedStart + 1 < trimmedEnd && text[trimmedStart] == '*' && text[trimmedStart + 1] == '/')
                    {
                        depth--;
                        trimmedStart += 2;
                    }
                    else trimmedStart++;
                }
                continue;
            }
            break;
        }
        while (trimmedEnd > trimmedStart && char.IsWhiteSpace(text[trimmedEnd - 1])) trimmedEnd--;
        if (trimmedStart >= trimmedEnd) return "";

        var slice = text[trimmedStart..trimmedEnd];
        if (IsCommentOnly(slice)) return "";
        return slice;
    }

    private static bool IsCommentOnly(string slice)
    {
        int i = 0, len = slice.Length;
        while (i < len)
        {
            while (i < len && char.IsWhiteSpace(slice[i])) i++;
            if (i >= len) return true;
            if (slice[i] == '-' && i + 1 < len && slice[i + 1] == '-')
            {
                i += 2;
                while (i < len && slice[i] != '\n') i++;
                continue;
            }
            if (slice[i] == '/' && i + 1 < len && slice[i + 1] == '*')
            {
                i += 2;
                while (i + 1 < len && !(slice[i] == '*' && slice[i + 1] == '/')) i++;
                i = Math.Min(len, i + 2);
                continue;
            }
            return false;
        }
        return true;
    }
}
