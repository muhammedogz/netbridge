# Rust

netbridge shows the HTTP and gRPC calls of a Rust app, with nothing to add to your code or your `Cargo.toml`.

```bash
netbridge -- cargo run
netbridge -- cargo watch -x run
netbridge --keep-open -- cargo test
netbridge -- sh -c "cargo build && ./target/debug/shop"
```

This works on Linux and macOS, from Rust 1.75 on. A call shows up with its headers, its bodies and the lines of your code it came from. Mock rules apply to all calls but gRPC.

netbridge captures:

- calls with reqwest 0.11 or later, async and blocking, and with the other clients that are built on hyper's
- calls on a connection that you make with hyper 0.14 or 1
- calls with ureq 3
- gRPC calls with tonic, with their messages, metadata and status. See [HTTP/2 and gRPC](grpc.md)
- the requests that a server on hyper gets, such as one with Axum, Rocket or tonic, and those of Actix Web

A call stands under the request it was made for, also when a task or a blocking function that you start with tokio makes it.

## With your framework

These were tested with reqwest as the client.

| Framework | Command |
| --- | --- |
| Axum 0.8 | `netbridge -- cargo run` or `netbridge -- cargo watch -x run` |
| Actix Web 4 | `netbridge -- cargo run` or `netbridge -- cargo watch -x run` |
| Rocket 0.5 | `netbridge -- cargo run` or `netbridge -- cargo watch -x run` |

An Actix handler that is done can still stream its body. Calls that are made by then stand on their own, not under the request.

## How it works

A Rust program loads nothing at startup, so netbridge has to be there when cargo builds it. It gives cargo a `RUSTC_WRAPPER`, which has rustc compile changed copies of up to seven crates: hyper, hyper-util, reqwest, tokio, tonic, ureq and actix-http. The copies are in your target folder. Your project, your `Cargo.lock` and the crates that cargo has downloaded stay as they are. If you have a `RUSTC_WRAPPER` of your own, such as sccache, netbridge has that one start the compiler.

The first run under netbridge compiles these crates and all that depend on them once more, which can take a minute or longer. Both builds then stay in your target folder, next to each other, so changing between `cargo run` with and without netbridge only links your program again. The folder gets up to twice as big. If a changed copy doesn't compile, your build goes on with the original crate.

## Limits

- A program that is there already, such as one from `cargo install`, runs without netbridge. It has to be built under netbridge.
- A program that you build under netbridge has netbridge in it. It does nothing unless netbridge started it, but run `cargo build` without netbridge before you deploy or copy a program from the target folder.
- Windows isn't covered yet. Your app runs there without netbridge.
- Calls with ureq 2, curl and awc, the client of Actix, don't show up.
- Calls with ureq stand on their own, not under the request they were made for.
- gRPC messages show up with the numbers of their fields, as the names aren't in the program.
- The lines of a call come from the debug info. A build without it, such as `cargo run --release`, has calls without lines.
- If your `Cargo.toml` takes one of these crates from a folder of yours, that crate stays as it is.
- With `cargo test`, the calls of all tests are in one list. The program ends after the tests, so use `--keep-open` to look at them.
