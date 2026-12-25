# HTTP/2 and gRPC

Calls over HTTP/2 show up like all others, and so do gRPC calls. netbridge shows gRPC on Node, Bun, Deno, Python, Ruby, .NET, Java, Kotlin, Go and Rust. [The page of each language](../README.md#pick-your-language) names the clients. On Node, netbridge shows every call through the `http2` module. got and axios use that module when you turn HTTP/2 on, and so do the clients for gRPC.

gRPC answers with HTTP status 200 even when a call fails, so the list shows the code the call ended with, such as `OK`, `NOT_FOUND` or `UNAVAILABLE`. The detail pane has the server's error message, the metadata, the trailers and the messages as JSON. Where a method streams, you get a list of its messages. `status:not_found` in the filter box finds a code by its name. `status:4xx` finds it too, along with every other code that puts the blame on the request.

On the wire the fields of a message have numbers. Their names are only in your `.proto` files. In Python, Ruby, .NET, Java and Go netbridge takes them from the code that `protoc` generated. On Node, `@grpc/grpc-js` gives netbridge the message as your code had it, with names, and so do the clients built on that package, such as nice-grpc, NestJS and those of Google Cloud. The names are there too when Next.js or another bundler has put the package into its own files. A Rust program doesn't have them, so there you see the numbers. For a client on Node that isn't built on `@grpc/grpc-js`, such as Connect with its binary format, it is the numbers too:

```json
{ "1": "7", "2": "Running shoe", "3": { "1": 4999, "2": "EUR" } }
```

The same goes for protobuf that is sent over plain HTTP.

What doesn't work yet:

- [Mock rules](mocks.md) don't apply to gRPC calls. On Node, Bun and Deno they don't apply to anything else that goes through the `http2` module either.
- netbridge can't [send a gRPC call again](ui.md#replay). Copy it as `grpcurl` and run that.
- On Python, a request to a gRPC server on asyncio shows up without the headers of its response, and one to a server with several ports may show up without its port.
- On Bun 1.2.15 `@grpc/grpc-js` gets no answers, and on Deno 2.6.7 the `http2` module is incomplete. Both are like that without netbridge too. Bun 1.3.14 and Deno 2.7.14 are fine.
