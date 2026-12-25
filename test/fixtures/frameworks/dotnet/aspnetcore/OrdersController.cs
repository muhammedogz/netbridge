using Microsoft.AspNetCore.Mvc;

namespace Shop;

/// <summary>MVC.</summary>
[Route("/orders")]
public class OrdersController(Prices prices) : Controller
{
    [HttpGet]
    public async Task<IActionResult> Index()
    {
        var first = await prices.First();
        var second = await prices.Second();
        Response.Headers["x-app"] = Prices.App();
        return Content($"[{first},{second}]", "application/json");
    }
}
