var builder = Host.CreateApplicationBuilder(args);
builder.Services.AddHttpClient();
builder.Services.AddHostedService<Worker>();
builder.Build().Run();

class Worker(IHttpClientFactory clients) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stopping)
    {
        while (!stopping.IsCancellationRequested)
        {
            var url = $"{Environment.GetEnvironmentVariable("ORIGIN")}/json?call=first";
            Console.WriteLine(await clients.CreateClient().GetStringAsync(url, stopping)); // first
            await Task.Delay(500, stopping);
        }
    }
}
