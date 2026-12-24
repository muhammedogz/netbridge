using Microsoft.AspNetCore.DataProtection;
using Shop;
using Shop.Components;

var origin = new Uri(Environment.GetEnvironmentVariable("ORIGIN")!);
var builder = WebApplication.CreateBuilder(args);
builder.Services.AddHttpClient("origin", client => client.BaseAddress = origin);
builder.Services.AddHttpClient<Prices>(client => client.BaseAddress = origin);
builder.Services.AddControllers();
// Its keys go to the home folder by default, and a test has no business there.
builder.Services.AddDataProtection().PersistKeysToFileSystem(new DirectoryInfo("obj/keys"));
builder.Services.AddRazorComponents().AddInteractiveServerComponents();

var app = builder.Build();
app.UseAntiforgery();
app.MapMinimal();
app.MapControllers();
app.MapRazorComponents<App>().AddInteractiveServerRenderMode();
app.Run();
