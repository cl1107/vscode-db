namespace VsCodeDb.Server.Sql;

using System.Text.Json;
using System.Xml.Linq;
using VsCodeDb.Server.Protocol;

/// <summary>
/// Normalizes dialect-specific EXPLAIN output into a unified PlanNode tree.
/// </summary>
public static class ExplainParser
{
    public static List<PlanNode> ParsePostgresJson(string json)
    {
        var nodes = new List<PlanNode>();
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        if (root.ValueKind == JsonValueKind.Array && root.GetArrayLength() > 0)
        {
            var first = root[0];
            if (first.TryGetProperty("Plan", out var plan))
            {
                WalkPostgresNode(plan, null, nodes);
            }
        }
        return nodes;
    }

    private static void WalkPostgresNode(JsonElement el, int? parentIdx, List<PlanNode> nodes)
    {
        var op = el.TryGetProperty("Node Type", out var nt) ? nt.GetString() ?? "Plan" : "Plan";
        var rel = el.TryGetProperty("Relation Name", out var rn) ? rn.GetString() : null;
        var indexName = el.TryGetProperty("Index Name", out var idxName) ? idxName.GetString() : null;
        var paramParts = new List<string>();
        if (!string.IsNullOrEmpty(rel)) paramParts.Add(rel);
        if (!string.IsNullOrEmpty(indexName)) paramParts.Add($"using {indexName}");

        var props = new List<PlanProperty>();
        foreach (var prop in el.EnumerateObject())
        {
            if (prop.Name is "Plans" or "Node Type") continue;
            if (prop.Value.ValueKind is JsonValueKind.String or JsonValueKind.Number or JsonValueKind.True or JsonValueKind.False)
            {
                props.Add(new PlanProperty { Name = prop.Name, Value = prop.Value.ToString() });
            }
        }

        var currentIdx = nodes.Count;
        nodes.Add(new PlanNode
        {
            Parent = parentIdx,
            Operation = op,
            Params = string.Join(" ", paramParts),
            Properties = props
        });

        if (el.TryGetProperty("Plans", out var children) && children.ValueKind == JsonValueKind.Array)
        {
            foreach (var child in children.EnumerateArray())
            {
                WalkPostgresNode(child, currentIdx, nodes);
            }
        }
    }

    public static List<PlanNode> ParseMySqlJson(string json)
    {
        var nodes = new List<PlanNode>();
        using var doc = JsonDocument.Parse(json);
        WalkGenericJson("query_block", doc.RootElement, null, nodes);
        return nodes;
    }

    private static void WalkGenericJson(string name, JsonElement el, int? parentIdx, List<PlanNode> nodes)
    {
        if (el.ValueKind == JsonValueKind.Object)
        {
            var props = new List<PlanProperty>();
            var childProps = new List<(string Key, JsonElement Value)>();
            string param = "";

            foreach (var p in el.EnumerateObject())
            {
                if (p.Name == "table_name" && p.Value.ValueKind == JsonValueKind.String)
                {
                    param = p.Value.GetString() ?? "";
                }
                if (p.Value.ValueKind is JsonValueKind.Object or JsonValueKind.Array)
                {
                    childProps.Add((p.Name, p.Value));
                }
                else if (p.Value.ValueKind != JsonValueKind.Null)
                {
                    props.Add(new PlanProperty { Name = p.Name, Value = p.Value.ToString() });
                }
            }

            int idx = nodes.Count;
            nodes.Add(new PlanNode
            {
                Parent = parentIdx,
                Operation = name,
                Params = param,
                Properties = props
            });

            foreach (var (key, val) in childProps)
            {
                if (val.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in val.EnumerateArray())
                    {
                        WalkGenericJson(key, item, idx, nodes);
                    }
                }
                else
                {
                    WalkGenericJson(key, val, idx, nodes);
                }
            }
        }
    }

    public static List<PlanNode> ParseSqlServerXml(string xml)
    {
        var nodes = new List<PlanNode>();
        var doc = XDocument.Parse(xml);
        XNamespace ns = doc.Root?.GetDefaultNamespace() ?? XNamespace.None;

        var topRelOps = doc.Descendants(ns + "QueryPlan")
            .Elements(ns + "RelOp");

        foreach (var relOp in topRelOps)
        {
            WalkSqlServerRelOp(relOp, null, ns, nodes);
        }

        if (nodes.Count == 0)
        {
            nodes.Add(new PlanNode
            {
                Parent = null,
                Operation = "ShowPlan",
                Params = "",
                Properties = [new PlanProperty { Name = "xml", Value = xml.Length > 2000 ? xml[..2000] + "…" : xml }]
            });
        }
        return nodes;
    }

    private static void WalkSqlServerRelOp(XElement el, int? parentIdx, XNamespace ns, List<PlanNode> nodes)
    {
        var op = el.Attribute("PhysicalOp")?.Value ?? el.Attribute("LogicalOp")?.Value ?? "RelOp";
        var logical = el.Attribute("LogicalOp")?.Value ?? "";
        var props = el.Attributes()
            .Select(a => new PlanProperty { Name = a.Name.LocalName, Value = a.Value })
            .ToList();

        var idx = nodes.Count;
        nodes.Add(new PlanNode
        {
            Parent = parentIdx,
            Operation = op,
            Params = logical != op ? logical : "",
            Properties = props
        });

        foreach (var child in el.Descendants(ns + "RelOp").Where(c => c.Ancestors(ns + "RelOp").FirstOrDefault() == el))
        {
            WalkSqlServerRelOp(child, idx, ns, nodes);
        }
    }

    public static List<PlanNode> ParsePlainLines(IEnumerable<string> lines, string defaultOp = "Plan")
    {
        var nodes = new List<PlanNode>();
        var stack = new Stack<(int Indent, int Index)>();

        foreach (var raw in lines)
        {
            if (string.IsNullOrWhiteSpace(raw)) continue;
            int indent = 0;
            while (indent < raw.Length && (raw[indent] == ' ' || raw[indent] == '\t')) indent++;
            var trimmed = raw.Trim();

            while (stack.Count > 0 && stack.Peek().Indent >= indent)
            {
                stack.Pop();
            }

            int? parent = stack.Count > 0 ? stack.Peek().Index : null;
            int idx = nodes.Count;
            nodes.Add(new PlanNode
            {
                Parent = parent,
                Operation = trimmed,
                Params = "",
                Properties = []
            });
            stack.Push((indent, idx));
        }

        if (nodes.Count == 0)
        {
            nodes.Add(new PlanNode { Parent = null, Operation = defaultOp, Params = "", Properties = [] });
        }
        return nodes;
    }
}
