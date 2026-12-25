namespace Shop;

/// <summary>A minimal API, with a client by its name.</summary>
public static class Minimal
{
    const string App = "shop";

    public static void MapMinimal(this WebApplication app) => app.MapGet("/checkout", Checkout);

    static async Task<IResult> Checkout(IHttpClientFactory clients, HttpResponse response)
    {
        var client = clients.CreateClient("origin");
        var first = await client.GetStringAsync("/json?call=first"); // first
        await Task.Delay(10);
        var second = await client.GetStringAsync("/json?call=second"); // second
        response.Headers["x-app"] = App;
        return Results.Text($"[{first},{second}]", "application/json");
    }
}
