namespace Shop;

/// <summary>A typed client.</summary>
public class Prices(HttpClient client)
{
    public Task<string> First() => client.GetStringAsync("/json?call=first"); // first

    public async Task<string> Second()
    {
        await Task.Yield();
        return await client.GetStringAsync("/json?call=second"); // second
    }

    public static string App() => "shop";
}
