using Google.Protobuf;
using Grpc.Core;
using Grpc.Net.Client;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Shop.V1;
using System.Net;

namespace Fixtures;

/// <summary>The cases with gRPC. The name of the case is in the metadata of each call.</summary>
public static class Shops
{
    private sealed class Service : Shop.V1.Shop.ShopBase
    {
        private static readonly HttpClient Client = new();
        private static string Url(string path, ServerCallContext context) => $"{Cases.Origin}{path}?case=in-{context.RequestHeaders.GetValue("x-case")}";

        public override async Task<Product> GetProduct(ProductRequest request, ServerCallContext context)
        {
            await Client.GetStringAsync(Url("/json", context));
            if (request.Id == "none") throw new RpcException(new Status(StatusCode.NotFound, "no such product: ü"), new Metadata { { "x-reason", "unknown" } });
            if (request.Id == "oops") throw new InvalidOperationException("oops");
            if (request.Id == "late") await Task.Delay(60_000, context.CancellationToken);
            await context.WriteResponseHeadersAsync(new Metadata { { "x-server", "one" }, { "x-bin", new byte[] { 0, 255 } } });
            context.ResponseTrailers.Add("x-took", "3ms");
            return new Product
            {
                Id = request.Id, Name = "Shoe ü", Price = new Price { Cents = 9007199254740993, Currency = "EUR" }, Tags = { "new", "red" },
                Kind = Kind.Shoe, Weight = 0.5, Image = ByteString.CopyFrom(0, 255), Sizes = { { "m", 3 } },
            };
        }

        public override async Task ListProducts(ProductRequest request, IServerStreamWriter<Product> response, ServerCallContext context)
        {
            for (var i = 1; i <= 2; i++)
            {
                await Client.GetStringAsync(Url("/terse", context));
                await response.WriteAsync(new Product { Id = $"{i}" });
                if (request.Id == "all") await Task.Delay(60_000, context.CancellationToken);
            }
        }

        public override async Task<Summary> AddProducts(IAsyncStreamReader<Product> requests, ServerCallContext context)
        {
            var count = 0;
            while (await requests.MoveNext()) count++;
            return new Summary { Count = count };
        }

        public override async Task Chat(IAsyncStreamReader<Product> requests, IServerStreamWriter<Product> response, ServerCallContext context)
        {
            while (await requests.MoveNext()) await response.WriteAsync(requests.Current);
        }
    }

    private static Metadata Of(string name) => new() { { "x-case", name }, { "x-bin", new byte[] { 0, 255 } } };

    private static Task<object?> With(Func<Shop.V1.Shop.ShopClient, Task<object?>> action) => Cases.With(
        builder =>
        {
            builder.Services.AddGrpc(options => options.ResponseCompressionAlgorithm = "gzip");
            builder.WebHost.ConfigureKestrel(kestrel => kestrel.Listen(IPAddress.Loopback, 0, listen => listen.Protocols = HttpProtocols.Http2));
        },
        app =>
        {
            // The server has a timer for the deadline too, and could be the first to give up.
            app.Use((context, next) =>
            {
                context.Request.Headers.Remove("grpc-timeout");
                return next(context);
            });
            app.MapGrpcService<Service>();
        },
        async url =>
        {
            using var channel = GrpcChannel.ForAddress(url);
            return await action(new Shop.V1.Shop.ShopClient(channel));
        });

    private static async Task<object?> GrpcUnary() => await With(async shop =>
    {
        var call = shop.GetProductAsync(new ProductRequest { Id = "7" }, Of("GrpcUnary"));
        var product = await call;
        var headers = await call.ResponseHeadersAsync;
        var unknown = await Cases.ErrorOf(async () => await shop.GetProductAsync(new ProductRequest { Id = "none" }, Of("GrpcUnary")));
        var failed = await Cases.ErrorOf(async () => await shop.GetProductAsync(new ProductRequest { Id = "oops" }, Of("GrpcUnary")));
        var synchronous = shop.GetProduct(new ProductRequest { Id = "8" }, Of("GrpcUnary"));
        return new object[]
        {
            JsonFormatter.Default.Format(product), headers.GetValue("x-server")!, headers.GetValueBytes("x-bin")!, call.GetTrailers().Select(entry => entry.Key).ToArray(), $"{call.GetStatus()}",
            unknown, failed, JsonFormatter.Default.Format(synchronous),
        };
    });

    private static async Task<object?> GrpcStreams() => await With(async shop =>
    {
        var seen = new List<string>();
        using (var list = shop.ListProducts(new ProductRequest(), Of("GrpcStreams")))
        {
            await foreach (var product in list.ResponseStream.ReadAllAsync()) seen.Add(product.Id);
        }
        using (var some = shop.ListProducts(new ProductRequest { Id = "all" }, Of("GrpcStreams")))
        {
            await some.ResponseStream.MoveNext(default);
            seen.Add("only " + some.ResponseStream.Current.Id);
        }
        using (var add = shop.AddProducts(Of("GrpcStreams")))
        {
            foreach (var id in new[] { "1", "2" }) await add.RequestStream.WriteAsync(new Product { Id = id });
            await add.RequestStream.CompleteAsync();
            seen.Add((await add).ToString());
        }
        using (var chat = shop.Chat(Of("GrpcStreams")))
        {
            foreach (var id in new[] { "1", "2" })
            {
                await chat.RequestStream.WriteAsync(new Product { Id = id });
                await chat.ResponseStream.MoveNext(default);
                seen.Add("back " + chat.ResponseStream.Current.Id);
            }
            await chat.RequestStream.CompleteAsync();
            seen.Add($"{await chat.ResponseStream.MoveNext(default)} {chat.GetStatus()}");
        }
        return seen;
    });

    private static async Task<object?> GrpcTooLate() => await With(async shop =>
        await Cases.ErrorOf(async () => await shop.GetProductAsync(new ProductRequest { Id = "late" }, Of("GrpcTooLate"), DateTime.UtcNow.AddSeconds(1))));

    private static async Task<object?> GrpcRefused()
    {
        using var channel = GrpcChannel.ForAddress("http://127.0.0.1:9");
        return await Cases.ErrorOf(async () => await new Shop.V1.Shop.ShopClient(channel).GetProductAsync(new ProductRequest { Id = "7" }, Of("GrpcRefused")));
    }
}
