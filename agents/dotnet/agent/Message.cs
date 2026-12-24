using System.Globalization;
using System.Text;

namespace Netbridge;

/// <summary>A line of JSON for the collector. System.Text.Json could write it too, but to load that takes an app longer than all else.</summary>
internal sealed class Message
{
    private readonly List<(string Name, object Value)> fields = new();

    /// <summary>Without a value there is no such field.</summary>
    public Message Add(string name, object? value)
    {
        if (value != null) fields.Add((name, value));
        return this;
    }

    /// <summary>Without its body only the size of that is told.</summary>
    public string ToJson(bool withBody = true)
    {
        var json = new StringBuilder("{", 256);
        foreach (var (name, value) in fields)
        {
            if (json.Length > 1) json.Append(',');
            if (name == "body" && !withBody) Write(json.Append("\"size\":"), ((string)value).Length / 4L * 3);
            else Write(json.Append('"').Append(name).Append("\":"), value);
        }
        return json.Append('}').ToString();
    }

    private static void Write(StringBuilder json, object value)
    {
        switch (value)
        {
            case string text:
                Write(json, text);
                break;
            case bool yes:
                json.Append(yes ? "true" : "false");
                break;
            case IFormattable number:
                json.Append(number.ToString(null, CultureInfo.InvariantCulture));
                break;
            case Message message:
                json.Append(message.ToJson());
                break;
            case IEnumerable<object> list:
                json.Append('[');
                foreach (var one in list)
                {
                    if (json[^1] != '[') json.Append(',');
                    Write(json, one);
                }
                json.Append(']');
                break;
            default:
                throw new ArgumentException(value.GetType().Name);
        }
    }

    private static void Write(StringBuilder json, string text)
    {
        json.Append('"');
        for (var i = 0; i < text.Length; i++)
        {
            var sign = text[i];
            // One half of a character makes no UTF-8.
            var isPair = char.IsHighSurrogate(sign) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]);
            if (isPair) json.Append(sign).Append(text[++i]);
            else if (sign is '"' or '\\') json.Append('\\').Append(sign);
            else if (sign < ' ' || char.IsSurrogate(sign)) json.Append("\\u").Append(((int)sign).ToString("x4"));
            else json.Append(sign);
        }
        json.Append('"');
    }
}
