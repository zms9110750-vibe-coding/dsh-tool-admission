namespace BlazorDemo.Models;

public enum EdgeState
{
    Unset,
    Include,
    Exclude,
}

public sealed class ToolItem
{
    public string Name { get; init; } = "";
    public string Source { get; init; } = "";
    public bool IsMcp { get; init; }
    public bool ReadOnly { get; init; }
    public bool Destructive { get; init; }
    public bool Idempotent { get; init; }
    public bool OpenWorld { get; init; }
}

public sealed class Config
{
    public string Name { get; set; } = "";
    public string GroupId { get; init; } = "";
    public bool IsUserConfig { get; init; }
    public bool Listed { get; set; }
    public bool Locked { get; init; }
    public bool Broken { get; init; }
    public bool IsBlacklist { get; set; }
    public bool Activated { get; set; }
    public bool IsDirty { get; set; }
    public string? Message { get; set; }
    public Dictionary<string, EdgeState> Edges { get; } = new();
    public List<string> Refs { get; } = new();

    // 用户改过的引用：目标配置的 Key -> 这条引用在不在。
    // 存过就覆盖基线，与值是否相同无关——基线会变。
    public Dictionary<string, bool> RefOverrides { get; } = new();

    // 演示用的基线快照：构造时记下，重置时恢复。
    public Dictionary<string, EdgeState> BaselineEdges { get; } = new();
    public List<string> BaselineRefs { get; } = new();
    public string? BaselineMessage { get; set; }
    public bool BaselineIsBlacklist { get; set; }

    public EdgeState StateOf(string tool)
        => Edges.TryGetValue(tool, out var value) ? value : EdgeState.Unset;

    public string Key => $"{GroupId}/{Name}";

    public string DisplayName => Name.Contains('/') ? Name[(Name.IndexOf('/') + 1)..] : Name;

    public void RenameTo(string name) => Name = name;

    public void CaptureBaseline()
    {
        BaselineEdges.Clear();
        foreach (var pair in Edges) BaselineEdges[pair.Key] = pair.Value;

        BaselineRefs.Clear();
        BaselineRefs.AddRange(Refs);

        BaselineMessage = Message;
        BaselineIsBlacklist = IsBlacklist;
    }

    public void RestoreBaseline()
    {
        Edges.Clear();
        foreach (var pair in BaselineEdges) Edges[pair.Key] = pair.Value;

        Refs.Clear();
        Refs.AddRange(BaselineRefs);

        Message = BaselineMessage;
        IsBlacklist = BaselineIsBlacklist;
        RefOverrides.Clear();
        IsDirty = false;
    }
}

public sealed class Group
{
    public string Id { get; init; } = "";
    public string Display { get; init; } = "";
    public bool External { get; init; }
    public bool Working { get; set; } = true;
    public bool Expanded { get; set; } = true;
    public List<Config> Configs { get; } = new();
}
