using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEngine;
using static UnityVibeOS.BridgeParams;

namespace UnityVibeOS
{
    /// <summary>
    /// Read and write C# (and other text) source files under the project. This is what lets Claude
    /// author and surgically edit game code instead of guessing. Writes go to disk and trigger an
    /// AssetDatabase import so Unity recompiles; the MCP layer gates writes behind the 'script'
    /// safety target. Edits are SHA-preconditionable to guard against clobbering concurrent changes.
    ///
    /// Three editing strategies, increasing in structure:
    ///   - ApplyTextEdits: deterministic line/column range replacements (always exact).
    ///   - ApplyStructuredEdits: method/anchor-aware ops (replace_method, insert_method, anchors).
    ///   - Create: write a whole new file.
    /// A brace scanner masks out comments and string/char literals first, so method/brace matching
    /// never trips on a '{' or method name that lives inside a string or comment.
    /// </summary>
    public static class ScriptEditor
    {
        const long MaxFileBytes = 8L * 1024 * 1024; // 8 MiB — source files are small; cap pathological reads.
        static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);
        static readonly UTF8Encoding StrictUtf8 = new UTF8Encoding(false, true);
        static readonly Encoding Latin1 = Encoding.GetEncoding(28591);
        // Patterns come from the agent and run on the main thread, where one that backtracks
        // exponentially, like (a+)+$, would freeze the Editor for good.
        static readonly TimeSpan RegexTimeout = TimeSpan.FromSeconds(2);
        static readonly Regex ConstructorInitializer = new Regex(@"\G:\s*(?:this|base)\s*\(");

        // ---------- Read-side handlers ----------

        public static IDictionary<string, object> Read(IDictionary<string, object> p)
        {
            string assetPath = ReqPath(p, "path");
            string abs = ResolveExisting(assetPath, requireText: true);
            byte[] bytes = File.ReadAllBytes(abs);
            if (bytes.Length > MaxFileBytes) throw Invalid($"File is {bytes.Length} bytes; exceeds the {MaxFileBytes} byte read cap.");
            string contents = Decode(bytes);

            int startLine = GetInt(p, "startLine", 0);
            int endLine = GetInt(p, "endLine", 0);
            bool truncated = false;
            if (startLine > 0)
            {
                var lines = SplitLines(contents);
                int s = Math.Max(1, startLine);
                int e = endLine > 0 ? Math.Min(lines.Count, endLine) : lines.Count;
                if (s <= lines.Count)
                {
                    contents = string.Join("\n", lines.GetRange(s - 1, Math.Max(0, e - s + 1)));
                    truncated = (s > 1) || (e < lines.Count);
                }
            }

            return new Dictionary<string, object>
            {
                { "path", assetPath },
                { "contents", contents },
                { "sha256", Sha256(bytes) },
                { "lineCount", CountLines(Decode(bytes)) },
                { "sizeBytes", bytes.Length },
                { "truncated", truncated }
            };
        }

        public static IDictionary<string, object> GetSha(IDictionary<string, object> p)
        {
            string assetPath = ReqPath(p, "path");
            string abs = ToAbsoluteUnderProject(assetPath, requireText: true);
            if (!File.Exists(abs))
            {
                return new Dictionary<string, object>
                {
                    { "path", assetPath }, { "exists", false }, { "sha256", "" }, { "sizeBytes", 0 }, { "lineCount", 0 }
                };
            }
            byte[] bytes = File.ReadAllBytes(abs);
            return new Dictionary<string, object>
            {
                { "path", assetPath },
                { "exists", true },
                { "sha256", Sha256(bytes) },
                { "sizeBytes", bytes.Length },
                { "lineCount", CountLines(Decode(bytes)) }
            };
        }

        public static IDictionary<string, object> FindInFile(IDictionary<string, object> p)
        {
            string assetPath = ReqPath(p, "path");
            string pattern = Str(p, "pattern");
            if (string.IsNullOrEmpty(pattern)) throw Invalid("Missing 'pattern'.");
            bool ignoreCase = GetBool(p, "ignoreCase", false);
            int maxResults = GetInt(p, "maxResults", 100);
            string abs = ResolveExisting(assetPath, requireText: true);
            string contents = Decode(File.ReadAllBytes(abs));

            Regex rx;
            try { rx = new Regex(pattern, ignoreCase ? RegexOptions.IgnoreCase | RegexOptions.Multiline : RegexOptions.Multiline, RegexTimeout); }
            catch (Exception e) { throw Invalid($"Invalid regex: {e.Message}"); }

            var lines = SplitLines(contents);
            var matches = new List<object>();
            bool truncated = false;
            try
            {
                for (int i = 0; i < lines.Count; i++)
                {
                    foreach (Match m in rx.Matches(lines[i]))
                    {
                        if (matches.Count >= maxResults) { truncated = true; break; }
                        matches.Add(new Dictionary<string, object>
                        {
                            { "line", i + 1 },
                            { "column", m.Index + 1 },
                            { "match", m.Value },
                            { "lineText", lines[i].Length > 400 ? lines[i].Substring(0, 400) : lines[i] }
                        });
                    }
                    if (truncated) break;
                }
            }
            catch (RegexMatchTimeoutException) { throw TooSlow(pattern); }

            return new Dictionary<string, object>
            {
                { "path", assetPath },
                { "pattern", pattern },
                { "matchCount", matches.Count },
                { "matches", matches },
                { "truncated", truncated }
            };
        }

        // ---------- Write-side handlers ----------

        public static IDictionary<string, object> Create(IDictionary<string, object> p)
        {
            string assetPath = ReqPath(p, "path");
            string contents = p.TryGetValue("contents", out var c) && c != null ? c.ToString() : "";
            bool overwrite = GetBool(p, "overwrite", false);
            if (!assetPath.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
                throw Invalid("unity_create_script requires a path ending in .cs. Use unity_apply_text_edits for other text assets.");
            string abs = ToAbsoluteUnderProject(assetPath, requireText: true, allowAssetsOnly: true);
            if (File.Exists(abs) && !overwrite)
                throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", $"'{assetPath}' already exists. Pass overwrite:true to replace it, or edit it with unity_apply_text_edits.");

            byte[] bytes = Utf8NoBom.GetBytes(contents);
            Directory.CreateDirectory(Path.GetDirectoryName(abs));
            File.WriteAllBytes(abs, bytes);
            ImportPath(assetPath);

            return new Dictionary<string, object>
            {
                { "applied", true },
                { "summary", $"Created script {assetPath} ({CountLines(contents)} lines)" },
                { "path", assetPath },
                { "createdPath", assetPath },
                { "sha256After", Sha256(bytes) },
                { "changed", true },
                { "undoable", false }
            };
        }

        public static IDictionary<string, object> ApplyTextEdits(IDictionary<string, object> p)
        {
            string assetPath = ReqPath(p, "path");
            string abs = ResolveExisting(assetPath, requireText: true);
            byte[] before = File.ReadAllBytes(abs);
            string shaBefore = Sha256(before);
            CheckPrecondition(p, shaBefore);
            string contents = Decode(before);

            var rawEdits = AsList(p, "edits");
            if (rawEdits == null || rawEdits.Count == 0) throw Invalid("Missing 'edits' (a non-empty array of range edits).");

            var spans = new List<(int start, int end, string text)>();
            foreach (var item in rawEdits)
            {
                if (!(item is IDictionary<string, object> e)) throw Invalid("Each edit must be an object.");
                int startLine = GetInt(e, "startLine", 0);
                int startCol = GetInt(e, "startCol", 1);
                int endLine = GetInt(e, "endLine", startLine);
                int endCol = GetInt(e, "endCol", startCol);
                string newText = WithLineEndingsOf(contents, e.TryGetValue("newText", out var nt) && nt != null ? nt.ToString() : "");
                if (startLine < 1) throw Invalid("Edit 'startLine' is 1-based and required.");
                int s = OffsetOf(contents, startLine, startCol);
                int en = OffsetOf(contents, endLine, endCol);
                if (en < s) throw Invalid($"Edit end ({endLine}:{endCol}) precedes start ({startLine}:{startCol}).");
                spans.Add((s, en, newText));
            }

            // Detect overlaps, then apply from the end so earlier offsets stay valid. Edits that start at
            // the same position keep their given order, with inserts ahead of the replacement.
            var ordered = spans.OrderBy(x => x.start).ThenBy(x => x.end).ToList();
            for (int i = 1; i < ordered.Count; i++)
                if (ordered[i].start < ordered[i - 1].end)
                    throw Invalid("Edits overlap. Make ranges disjoint, or apply them in separate calls.");

            var sb = new StringBuilder(contents);
            foreach (var span in Enumerable.Reverse(ordered))
                sb.Remove(span.start, span.end - span.start).Insert(span.start, span.text);
            string updated = sb.ToString();

            return WriteResult(assetPath, abs, before, contents, updated, GetBool(p, "preview", false), $"Applied {spans.Count} text edit(s) to {assetPath}", spans.Count);
        }

        public static IDictionary<string, object> ApplyStructuredEdits(IDictionary<string, object> p)
        {
            string assetPath = ReqPath(p, "path");
            string abs = ResolveExisting(assetPath, requireText: true);
            byte[] before = File.ReadAllBytes(abs);
            string shaBefore = Sha256(before);
            CheckPrecondition(p, shaBefore);
            string original = Decode(before);

            var rawEdits = AsList(p, "edits");
            if (rawEdits == null || rawEdits.Count == 0) throw Invalid("Missing 'edits' (a non-empty array of structured ops).");

            string text = original;
            int count = 0;
            foreach (var item in rawEdits)
            {
                if (!(item is IDictionary<string, object> e)) throw Invalid("Each edit must be an object.");
                text = ApplyOneStructured(text, e, assetPath);
                count++;
            }

            return WriteResult(assetPath, abs, before, original, text, GetBool(p, "preview", false), $"Applied {count} structured edit(s) to {assetPath}", count);
        }

        // ---------- Structured op engine ----------

        static string ApplyOneStructured(string text, IDictionary<string, object> e, string assetPath)
        {
            string op = (Str(e, "op") ?? "").Trim();
            string newText = WithLineEndingsOf(text, e.TryGetValue("newText", out var nt) && nt != null ? nt.ToString() : "");
            string method = newText.Trim('\r', '\n');
            string nl = WithLineEndingsOf(text, "\n");
            if (method.Length == 0 && (op == "replace_method" || op == "insert_method")) throw Invalid($"{op} needs 'newText'.");
            switch (op)
            {
                case "prepend":
                    return newText + (newText.EndsWith("\n", StringComparison.Ordinal) ? "" : nl) + text;
                case "append":
                    return text + (text.EndsWith("\n", StringComparison.Ordinal) ? "" : nl) + newText + (newText.EndsWith("\n", StringComparison.Ordinal) ? "" : nl);
                case "replace_method":
                {
                    var old = FindMethod(text, ReqStr(e, "name", "replace_method needs 'name'"), Str(e, "className"), GetInt(e, "index", 0));
                    // What stands above the signature stays, unless the new text brings its own.
                    string head = method.TrimStart();
                    int from = head.StartsWith("//", StringComparison.Ordinal) || head.StartsWith("/*", StringComparison.Ordinal) ? old.comments
                        : head.StartsWith("[", StringComparison.Ordinal) ? old.attributes
                        : old.signature;
                    if (head.Length < method.Length) from = StartOfIndentation(text, from);
                    return text.Substring(0, from) + method + text.Substring(old.end);
                }
                case "delete_method":
                {
                    var old = FindMethod(text, ReqStr(e, "name", "delete_method needs 'name'"), Str(e, "className"), GetInt(e, "index", 0));
                    int from = StartOfIndentation(text, old.comments);
                    string head = text.Substring(0, from), tail = text.Substring(old.end + TrailingComment(text, old.end));
                    // The line break goes too, and one of the blank lines around the method.
                    var gap = Regex.Match(tail, @"\A[ \t]*\r?\n([ \t]*\r?\n)?");
                    if (gap.Success && from == StartOfLine(text, from))
                    {
                        tail = tail.Substring(gap.Length);
                        if (!gap.Groups[1].Success) head = Regex.Replace(head, @"(?<=\n)[ \t]*\r?\n\z", "");
                    }
                    return head + tail;
                }
                case "insert_method":
                {
                    string position = (Str(e, "position") ?? "end_of_class").Trim();
                    if (position == "after" || position == "before")
                    {
                        var other = FindMethod(text, ReqStr(e, "name", "insert_method after/before needs 'name'"), Str(e, "className"), GetInt(e, "index", 0));
                        if (position == "before") return text.Insert(StartOfIndentation(text, other.comments), method + nl + nl);
                        return text.Insert(other.end + TrailingComment(text, other.end), nl + nl + method);
                    }
                    if (position != "end_of_class") throw Invalid($"Unknown position '{position}'. Use end_of_class, after or before.");
                    int close = EndOfClass(text, Str(e, "className"), assetPath);
                    int at = StartOfIndentation(text, close);
                    string body = text.Substring(0, at);
                    bool separated = at == StartOfLine(text, at) && Regex.IsMatch(body, @"(\{\s*|\n[ \t]*\r?\n)\z");
                    return body + (separated ? "" : nl) + method + nl + text.Substring(at);
                }
                case "anchor_insert":
                {
                    var (mStart, mEnd) = MatchAnchor(text, ReqStr(e, "anchor", "anchor_insert needs 'anchor'"), GetBool(e, "ignoreCase", false));
                    string where = (Str(e, "position") ?? "after").Trim();
                    int at = where == "before" ? mStart : mEnd;
                    return text.Substring(0, at) + newText + text.Substring(at);
                }
                case "anchor_replace":
                {
                    var (mStart, mEnd) = MatchAnchor(text, ReqStr(e, "anchor", "anchor_replace needs 'anchor'"), GetBool(e, "ignoreCase", false));
                    return text.Substring(0, mStart) + newText + text.Substring(mEnd);
                }
                case "anchor_delete":
                {
                    var (mStart, mEnd) = MatchAnchor(text, ReqStr(e, "anchor", "anchor_delete needs 'anchor'"), GetBool(e, "ignoreCase", false));
                    return text.Substring(0, mStart) + text.Substring(mEnd);
                }
                default:
                    throw Invalid($"Unknown structured op '{op}'. Use replace_method|insert_method|delete_method|anchor_insert|anchor_replace|anchor_delete|prepend|append.");
            }
        }

        // ---------- Code-aware scanning ----------

        /// <summary>
        /// Returns a copy of <paramref name="src"/> with every comment, preprocessor line and string/char literal
        /// replaced by spaces (newlines preserved). Brace/method matching runs on this mask so a
        /// '{', '}' or identifier inside a string or comment is never mistaken for real code.
        /// </summary>
        static string MaskCommentsAndStrings(string src)
        {
            var sb = new StringBuilder(src.Length);
            int i = 0, n = src.Length;
            while (i < n)
            {
                char ch = src[i];
                // Line comment
                if (ch == '/' && i + 1 < n && src[i + 1] == '/')
                {
                    while (i < n && src[i] != '\n') { sb.Append(src[i] == '\n' ? '\n' : ' '); i++; }
                    continue;
                }
                // Block comment
                if (ch == '/' && i + 1 < n && src[i + 1] == '*')
                {
                    while (i < n && !(src[i] == '*' && i + 1 < n && src[i + 1] == '/')) { sb.Append(src[i] == '\n' ? '\n' : ' '); i++; }
                    if (i < n) { sb.Append(' '); i++; } // *
                    if (i < n) { sb.Append(' '); i++; } // /
                    continue;
                }
                // Preprocessor line such as #if or #region
                if (ch == '#')
                {
                    while (i < n && src[i] != '\n') { sb.Append(' '); i++; }
                    continue;
                }
                int end = StringStart(src, i) > 0 ? EndOfString(src, i) : ch == '\'' ? EndOfChar(src, i) : i;
                if (end > i)
                {
                    for (; i < end; i++) sb.Append(src[i] == '\n' ? '\n' : ' ');
                    continue;
                }
                sb.Append(ch);
                i++;
            }
            return sb.ToString();
        }

        // The length of the prefix and the quote if a string starts here, otherwise 0.
        static int StringStart(string src, int i)
        {
            int q = i;
            while (q < src.Length && q < i + 2 && (src[q] == '$' || src[q] == '@')) q++;
            return q < src.Length && src[q] == '"' ? q + 1 - i : 0;
        }

        // The position after a string. An interpolated one can contain code with strings of its own: $"{(on ? "a" : "b")}".
        static int EndOfString(string src, int i)
        {
            int start = i;
            i += StringStart(src, i);
            bool verbatim = src.IndexOf('@', start, i - start) >= 0, interpolated = src.IndexOf('$', start, i - start) >= 0;
            for (; i < src.Length; i++)
            {
                char ch = src[i], next = i + 1 < src.Length ? src[i + 1] : '\n';
                if (ch == '\n' && !verbatim) return i; // not finished on its line
                if (ch == '\\' && !verbatim && next != '\n') i++;
                else if (ch == '"' && verbatim && next == '"') i++;
                else if (ch == '"') return i + 1;
                else if (ch == '{' && interpolated && next == '{') i++;
                else if (ch == '{' && interpolated) i = EndOfHole(src, i, verbatim);
            }
            return src.Length;
        }

        // The last character of the {...} in an interpolated string.
        static int EndOfHole(string src, int i, bool verbatim)
        {
            for (int depth = 0; i < src.Length; i++)
            {
                char ch = src[i], next = i + 1 < src.Length ? src[i + 1] : '\n';
                if (ch == '\n' && !verbatim) return i - 1;
                if (StringStart(src, i) > 0) i = EndOfString(src, i) - 1;
                else if (ch == '\'') i = EndOfChar(src, i) - 1;
                else if (ch == '/' && next == '*') i = Math.Max(i, src.IndexOf("*/", i + 2, StringComparison.Ordinal) + 1);
                else if (ch == '{' || ch == '(' || ch == '[') depth++;
                else if ((ch == '}' || ch == ')' || ch == ']') && --depth == 0) return i;
                else if (ch == ':' && next == ':') i++; // global::
                else if (ch == ':' && depth == 1)
                {
                    // The rest is a format such as #.## or mm':'ss.
                    while (i + 1 < src.Length && src[i] != '}' && src[i + 1] != '"' && src[i + 1] != '\n') i++;
                    return i;
                }
            }
            return src.Length;
        }

        static int EndOfChar(string src, int i)
        {
            for (i++; i < src.Length && src[i] != '\n'; i++)
            {
                if (src[i] == '\'') return i + 1;
                if (src[i] == '\\' && i + 1 < src.Length && src[i + 1] != '\n') i++;
            }
            return i;
        }

        static string MaskOf(string text)
        {
            string mask = MaskCommentsAndStrings(text);
            if (mask.Count(c => c == '{') != mask.Count(c => c == '}'))
                throw Invalid("The braces in this file do not balance: one is missing, or #if branches split them. So the end of a method cannot be told. Use unity_apply_text_edits.");
            return mask;
        }

        static int MatchingBrace(string mask, int openIndex)
        {
            int depth = 0;
            for (int i = openIndex; i < mask.Length; i++)
            {
                if (mask[i] == '{') depth++;
                else if (mask[i] == '}') { depth--; if (depth == 0) return i; }
            }
            throw Invalid("Unbalanced braces: could not find the closing '}' of the target block.");
        }

        /// <summary>
        /// Finds a method: where the comments directly above it, its attributes and its signature begin,
        /// and where it ends (after the closing brace, or the ';' of an expression body).
        /// </summary>
        static (int comments, int attributes, int signature, int end) FindMethod(string text, string name, string className, int index)
        {
            string mask = MaskOf(text);
            int searchStart = 0, searchEnd = text.Length;
            if (!string.IsNullOrEmpty(className))
            {
                var cls = FindClassBody(text, mask, className);
                searchStart = cls.bodyOpen; searchEnd = cls.bodyClose;
            }

            // Candidate declarations: the method name immediately followed by '(' (or generic args then '('),
            // not preceded by '.' or 'new' (which would make it a call), found in real code (mask).
            var rx = new Regex(@"(?<![\w.]|\bnew\s+)" + Regex.Escape(name) + @"\s*(?:<[^>{}();]*>)?\s*\(", RegexOptions.None);
            var candidates = new List<(int comments, int attributes, int signature, int end)>();
            foreach (Match m in rx.Matches(mask))
            {
                if (m.Index < searchStart || m.Index >= searchEnd) continue;
                int parenOpen = mask.IndexOf('(', m.Index);
                if (parenOpen < 0) continue;
                int parenClose = MatchingParen(mask, parenOpen);
                if (parenClose < 0) continue;
                // After the parameter list: optional 'where' constraints, then '{' (block body) or '=>' (expression body).
                int j = SkipBlanks(mask, parenClose + 1);
                // A constructor can pass its arguments on first.
                var initializer = ConstructorInitializer.Match(mask, j);
                if (initializer.Success)
                {
                    int close = MatchingParen(mask, initializer.Index + initializer.Length - 1);
                    if (close < 0) continue;
                    j = SkipBlanks(mask, close + 1);
                }
                // Skip generic constraints
                while (j < searchEnd && mask[j] == 'w' && j + 5 < mask.Length && mask.Substring(j, 5) == "where")
                {
                    int brace = mask.IndexOf('{', j);
                    int arrow = mask.IndexOf("=>", j, StringComparison.Ordinal);
                    if (brace < 0 && arrow < 0) break;
                    j = (arrow >= 0 && (brace < 0 || arrow < brace)) ? arrow : brace;
                    break;
                }
                while (j < mask.Length && char.IsWhiteSpace(mask[j])) j++;
                int methodEnd;
                if (j < mask.Length && mask[j] == '{')
                {
                    methodEnd = MatchingBrace(mask, j) + 1;
                }
                else if (j + 1 < mask.Length && mask[j] == '=' && mask[j + 1] == '>')
                {
                    int semi = EndOfExpression(mask, j);
                    if (semi < 0) continue;
                    methodEnd = semi + 1;
                }
                else continue; // not a method declaration (e.g. a call or a field initializer)

                int boundary = DeclarationBoundary(mask, m.Index);
                int attributes = SkipBlanks(mask, boundary), signature = attributes;
                while (mask[signature] == '[' && MatchingParen(mask, signature, '[', ']') is int bracket && bracket > 0) signature = SkipBlanks(mask, bracket + 1);
                candidates.Add((StartOfComments(text, boundary, attributes), attributes, signature, methodEnd));
            }

            if (candidates.Count == 0)
                throw new BridgeRouter.HandlerError("OBJECT_NOT_FOUND", $"No method named '{name}'{(string.IsNullOrEmpty(className) ? "" : $" in class '{className}'")} found.");
            if (candidates.Count > 1 && index <= 0)
                throw new BridgeRouter.HandlerError("INVALID_ARGUMENT", $"{candidates.Count} methods named '{name}' (overloads). Pass 'index' (1-based) or 'className' to disambiguate.");
            int pick = index > 0 ? index - 1 : 0;
            if (pick < 0 || pick >= candidates.Count) throw Invalid($"index {index} out of range; {candidates.Count} match(es).");
            var found = candidates[pick];
            if (CutsPreprocessorBlock(text.Substring(found.comments, found.end - found.comments)))
                throw Invalid($"The declaration of '{name}' shares an #if block with other code. Use unity_apply_text_edits for it.");
            return found;
        }

        // Whether an #if or its #endif lies outside of the text.
        static bool CutsPreprocessorBlock(string text)
        {
            int depth = 0;
            foreach (Match m in Regex.Matches(text, @"^[ \t]*#[ \t]*(if|elif|else|endif)\b", RegexOptions.Multiline))
            {
                if (m.Groups[1].Value == "if") depth++;
                else if (depth == 0) return true;
                else if (m.Groups[1].Value == "endif") depth--;
            }
            return depth > 0;
        }

        static (int bodyOpen, int bodyClose) FindClassBody(string text, string mask, string className)
        {
            var rx = new Regex(@"\b(?:class|struct|interface)\s+@?" + Regex.Escape(className) + @"\b");
            var m = rx.Match(mask);
            if (!m.Success) throw new BridgeRouter.HandlerError("OBJECT_NOT_FOUND", $"No class/struct/interface named '{className}' found.");
            int brace = mask.IndexOf('{', m.Index);
            if (brace < 0) throw Invalid($"Could not find the body of '{className}'.");
            int close = MatchingBrace(mask, brace);
            return (brace, close);
        }

        /// <summary>The closing brace of a class, by default of the one the file is about.</summary>
        static int EndOfClass(string text, string className, string assetPath)
        {
            string mask = MaskOf(text);
            if (!string.IsNullOrEmpty(className)) return FindClassBody(text, mask, className).bodyClose;

            var types = new List<(string name, int close)>();
            foreach (Match m in Regex.Matches(mask, @"\b(?:class|struct|interface)\s+@?(\w+)"))
            {
                if (types.Count > 0 && m.Index < types[types.Count - 1].close) continue; // nested, or a constraint
                int open = mask.IndexOf('{', m.Index);
                if (open >= 0) types.Add((m.Groups[1].Value, MatchingBrace(mask, open)));
            }
            if (types.Count == 0) throw new BridgeRouter.HandlerError("OBJECT_NOT_FOUND", "No class/struct/interface found to insert into. Pass 'className'.");
            string file = Path.GetFileNameWithoutExtension(assetPath);
            foreach (var type in types)
                if (types.Count == 1 || type.name == file) return type.close;
            throw Invalid($"'{assetPath}' has several types ({string.Join(", ", types.Select(t => t.name))}). Pass 'className'.");
        }

        static (int start, int end) MatchAnchor(string text, string anchor, bool ignoreCase)
        {
            Regex rx;
            try { rx = new Regex(anchor, RegexOptions.Multiline | (ignoreCase ? RegexOptions.IgnoreCase : RegexOptions.None), RegexTimeout); }
            catch (Exception e) { throw Invalid($"Invalid anchor regex: {e.Message}"); }
            Match m;
            try { m = rx.Match(text); }
            catch (RegexMatchTimeoutException) { throw TooSlow(anchor); }
            if (!m.Success) throw new BridgeRouter.HandlerError("OBJECT_NOT_FOUND", $"Anchor /{anchor}/ did not match anything in the file.");
            return (m.Index, m.Index + m.Length);
        }

        static int MatchingParen(string mask, int openIndex, char open = '(', char close = ')')
        {
            int depth = 0;
            for (int i = openIndex; i < mask.Length; i++)
            {
                if (mask[i] == open) depth++;
                else if (mask[i] == close) { depth--; if (depth == 0) return i; }
            }
            return -1;
        }

        // The ';' of an expression body, or -1. A lambda in it can contain statements of its own.
        static int EndOfExpression(string mask, int index)
        {
            for (int depth = 0; index < mask.Length && depth >= 0; index++)
            {
                char ch = mask[index];
                if (ch == ';' && depth == 0) return index;
                if (ch == '{' || ch == '(') depth++;
                else if (ch == '}' || ch == ')') depth--;
            }
            return -1;
        }

        // Where the previous statement, block or brace ends. Brackets are passed over as a whole, because
        // attributes can contain braces.
        static int DeclarationBoundary(string mask, int nameIndex)
        {
            int depth = 0;
            for (int i = nameIndex - 1; i >= 0; i--)
            {
                char ch = mask[i];
                if (ch == ']') depth++;
                else if (ch == '[') depth--;
                else if (depth == 0 && (ch == ';' || ch == '{' || ch == '}')) return i + 1;
            }
            return 0;
        }

        static int SkipBlanks(string mask, int index)
        {
            while (index < mask.Length && char.IsWhiteSpace(mask[index])) index++;
            return index;
        }

        // Whole lines of comments without a blank line in between, up to the end of the text.
        static readonly Regex CommentLines = new Regex(@"^[ \t]*(?=/)(?:[ \t]*(?>//[^\n]*|/\*(?s:.*?)\*/[ \t]*\r?)\n)+\z", RegexOptions.Multiline, RegexTimeout);

        // The comments directly above a declaration belong to it. One behind the previous member on its line does not.
        static int StartOfComments(string text, int boundary, int declaration)
        {
            int line = StartOfLine(text, declaration);
            int from = text.IndexOf('\n', boundary) + 1;
            if (from <= 0 || from >= line) return declaration;
            string between = text.Substring(from, line - from);
            var comments = CommentLines.Match(between);
            return comments.Success ? from + between.IndexOf('/', comments.Index) : declaration;
        }

        static int StartOfLine(string text, int index)
        {
            int i = Math.Min(index, text.Length);
            while (i > 0 && text[i - 1] != '\n') i--;
            return i;
        }

        // The length of a comment that follows on the same line.
        static int TrailingComment(string text, int index) => Regex.Match(text.Substring(index), @"\A[ \t]*//[^\r\n]*").Length;

        // The start of the line if nothing but indentation stands in front of the position.
        static int StartOfIndentation(string text, int index)
        {
            int line = StartOfLine(text, index);
            return string.IsNullOrWhiteSpace(text.Substring(line, index - line)) ? line : index;
        }

        // Unity warns about files with mixed line endings, so new text takes on those of its file.
        static string WithLineEndingsOf(string file, string newText)
        {
            int first = file.IndexOf('\n');
            newText = newText.Replace("\r\n", "\n");
            return first > 0 && file[first - 1] == '\r' ? newText.Replace("\n", "\r\n") : newText;
        }

        // ---------- Shared helpers ----------

        static IDictionary<string, object> WriteResult(string assetPath, string abs, byte[] before, string oldText, string newText, bool preview, string summary, int editCount)
        {
            string shaBefore = Sha256(before);
            bool changed = !string.Equals(oldText, newText, StringComparison.Ordinal);
            if (preview)
            {
                return new Dictionary<string, object>
                {
                    { "applied", false },
                    { "summary", $"[preview] {summary}" },
                    { "path", assetPath },
                    { "sha256Before", shaBefore },
                    { "changed", changed },
                    { "editCount", editCount },
                    { "diff", UnifiedDiff(oldText, newText, assetPath) },
                    { "undoable", false }
                };
            }
            if (!changed)
            {
                return new Dictionary<string, object>
                {
                    { "applied", true }, { "summary", $"No change — file already matches." }, { "path", assetPath },
                    { "sha256Before", shaBefore }, { "sha256After", shaBefore }, { "changed", false }, { "editCount", editCount }, { "undoable", false }
                };
            }
            var (encoding, bom) = EncodingOf(before);
            if (encoding == Latin1 && newText.Any(c => c > 255))
                throw Invalid($"'{assetPath}' is not saved as UTF-8, and its encoding has no character for some of the new text. Convert the file to UTF-8 first.");
            byte[] after = before.Take(bom).Concat(encoding.GetBytes(newText)).ToArray();
            File.WriteAllBytes(abs, after);
            ImportPath(assetPath);
            return new Dictionary<string, object>
            {
                { "applied", true },
                { "summary", summary },
                { "path", assetPath },
                { "sha256Before", shaBefore },
                { "sha256After", Sha256(after) },
                { "changed", true },
                { "editCount", editCount },
                { "undoable", false }
            };
        }

        static string Decode(byte[] bytes)
        {
            var (encoding, bom) = EncodingOf(bytes);
            return encoding.GetString(bytes, bom, bytes.Length - bom);
        }

        // How a file is encoded, and the length of its byte order mark. Latin-1 has a character for every byte,
        // so a script in an older encoding survives an edit.
        static (Encoding encoding, int bom) EncodingOf(byte[] bytes)
        {
            if (bytes.Length > 1 && bytes[0] == 0xFF && bytes[1] == 0xFE) return (Encoding.Unicode, 2);
            if (bytes.Length > 1 && bytes[0] == 0xFE && bytes[1] == 0xFF) return (Encoding.BigEndianUnicode, 2);
            int bom = bytes.Length - StripBom(bytes).Length;
            try { StrictUtf8.GetCharCount(bytes, bom, bytes.Length - bom); return (Utf8NoBom, bom); }
            catch (DecoderFallbackException) { return (Latin1, bom); }
        }

        static void CheckPrecondition(IDictionary<string, object> p, string shaBefore)
        {
            string expected = Str(p, "preconditionSha256");
            if (!string.IsNullOrEmpty(expected) && !string.Equals(expected, shaBefore, StringComparison.OrdinalIgnoreCase))
                throw new BridgeRouter.HandlerError("INVALID_ARGUMENT",
                    "preconditionSha256 does not match the file on disk — it changed since you last read it. Re-read with unity_read_script and retry.",
                    new Dictionary<string, object> { { "currentSha256", shaBefore } });
        }

        static void ImportPath(string assetPath)
        {
            try { AssetDatabase.ImportAsset(assetPath, ImportAssetOptions.ForceUpdate); }
            catch { try { AssetDatabase.Refresh(); } catch { /* ignore */ } }
        }

        static int OffsetOf(string text, int line, int col)
        {
            if (line < 1) throw Invalid("Line numbers are 1-based.");
            int curLine = 1, i = 0;
            while (i < text.Length && curLine < line) { if (text[i] == '\n') curLine++; i++; }
            if (curLine < line) { if (line == curLine) return text.Length; return text.Length; }
            int col1 = Math.Max(1, col);
            int offset = i + (col1 - 1);
            // Clamp to the end of this line (don't run past the newline into the next line).
            int lineEnd = text.IndexOf('\n', i);
            if (lineEnd < 0) lineEnd = text.Length;
            else if (lineEnd > i && text[lineEnd - 1] == '\r') lineEnd--;
            if (offset > lineEnd) offset = lineEnd;
            return Math.Min(offset, text.Length);
        }

        static string UnifiedDiff(string a, string b, string label)
        {
            // Minimal, dependency-free line diff: emit a context-free replacement block.
            var la = SplitLines(a); var lb = SplitLines(b);
            int prefix = 0; while (prefix < la.Count && prefix < lb.Count && la[prefix] == lb[prefix]) prefix++;
            int suffix = 0; while (suffix < (la.Count - prefix) && suffix < (lb.Count - prefix) && la[la.Count - 1 - suffix] == lb[lb.Count - 1 - suffix]) suffix++;
            var sb = new StringBuilder();
            sb.Append($"--- a/{label}\n+++ b/{label}\n");
            sb.Append($"@@ -{prefix + 1},{la.Count - prefix - suffix} +{prefix + 1},{lb.Count - prefix - suffix} @@\n");
            for (int i = prefix; i < la.Count - suffix; i++) sb.Append("-" + la[i] + "\n");
            for (int i = prefix; i < lb.Count - suffix; i++) sb.Append("+" + lb[i] + "\n");
            return sb.ToString();
        }

        static string Sha256(byte[] bytes)
        {
            using (var sha = SHA256.Create())
            {
                var hash = sha.ComputeHash(StripBom(bytes));
                var sb = new StringBuilder(hash.Length * 2);
                foreach (var b in hash) sb.Append(b.ToString("x2"));
                return sb.ToString();
            }
        }

        static byte[] StripBom(byte[] bytes)
        {
            if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
            {
                var trimmed = new byte[bytes.Length - 3];
                Array.Copy(bytes, 3, trimmed, 0, trimmed.Length);
                return trimmed;
            }
            return bytes;
        }

        static List<string> SplitLines(string s) => new List<string>(s.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n'));
        static int CountLines(string s) => SplitLines(s).Count;

        // ---------- Path validation ----------

        static string ResolveExisting(string assetPath, bool requireText)
        {
            string abs = ToAbsoluteUnderProject(assetPath, requireText);
            if (!File.Exists(abs)) throw new BridgeRouter.HandlerError("ASSET_NOT_FOUND", $"No file at '{assetPath}'.");
            return abs;
        }

        static string ToAbsoluteUnderProject(string assetPath, bool requireText, bool allowAssetsOnly = false)
        {
            string norm = assetPath.Replace('\\', '/').Trim();
            if (norm.Contains("..")) throw Invalid("Path may not contain '..'.");
            bool underAssets = norm.StartsWith("Assets/", StringComparison.OrdinalIgnoreCase) || norm.Equals("Assets", StringComparison.OrdinalIgnoreCase);
            bool underPackages = norm.StartsWith("Packages/", StringComparison.OrdinalIgnoreCase);
            if (allowAssetsOnly && !underAssets) throw Invalid("New scripts must be created under Assets/.");
            if (!underAssets && !underPackages) throw Invalid("Path must be under Assets/ (or Packages/ for reads).");
            string abs = Path.GetFullPath(Path.Combine(ProjectInfo.ProjectPath, norm));
            string root = Path.GetFullPath(ProjectInfo.ProjectPath);
            if (!abs.StartsWith(root, StringComparison.OrdinalIgnoreCase)) throw Invalid("Resolved path escapes the project root.");
            return abs;
        }

        // ---------- Param helpers ----------

        static string ReqPath(IDictionary<string, object> p, string key)
        {
            string v = Str(p, key);
            if (string.IsNullOrEmpty(v)) throw Invalid($"Missing '{key}'.");
            return v;
        }

        static string ReqStr(IDictionary<string, object> p, string key, string message)
        {
            string v = Str(p, key);
            if (string.IsNullOrEmpty(v)) throw Invalid(message);
            return v;
        }

        static List<object> AsList(IDictionary<string, object> p, string key)
        {
            if (p == null || !p.TryGetValue(key, out var v) || v == null) return null;
            if (v is List<object> l) return l;
            if (v is IEnumerable<object> e) return new List<object>(e);
            return null;
        }

        static BridgeRouter.HandlerError Invalid(string message) => new BridgeRouter.HandlerError("INVALID_ARGUMENT", message);

        static BridgeRouter.HandlerError TooSlow(string pattern) => Invalid(
            $"Regex /{pattern}/ was stopped after {RegexTimeout.TotalSeconds:0}s: it backtracks too much. Avoid nested quantifiers such as (a+)+ or anchor it more tightly.");
    }
}
