# Rust

netbridge shows the HTTP and gRPC calls of a Rust app, with nothing to add to your code or your `Cargo.toml`.

```bash
netbridge -- cargo run
netbridge -- cargo watch -x run
netbridge --keep-open -- cargo test
netbridge -- sh -c "cargo build && ./target/debug/shop"
```

This works on Linux and macOS. netbridge captures:

- calls with reqwest, async and blocking, and with the other clients that are built on hyper's
- calls on a connection that you make with hyper
- calls with ureq 3
- gRPC calls with tonic, with their messages, metadata and status
- the requests that a server on hyper gets, such as one with Axum, Rocket or tonic, and those of Actix Web

A call shows up with its headers, its bodies and the lines of your code it came from. It stands under the request it was made for, also when a task or a blocking function that you start with tokio makes it. Mock rules apply to all calls but gRPC.

## How it works

A Rust program loads nothing at startup, so netbridge has to be there when cargo builds it. It gives cargo a `RUSTC_WRAPPER`, which has rustc compile changed copies of six crates: hyper, hyper-util, reqwest, tokio, tonic and ureq, and actix-http if you have it. The copies are in your target folder. Your project, your `Cargo.lock` and the crates that cargo has downloaded stay as they are.

The first run under netbridge compiles these crates and all that depend on them again, which can take a minute or more. Both builds then stay in your target folder, next to each other, so changing between `cargo run` with and without netbridge only links your program again. The folder gets up to twice as big. If a changed copy doesn't compile, your build goes on with the original crate.

## Limits

- A program that is there already, such as one from `cargo install`, runs without netbridge. It has to be built under netbridge.
- A program that you build under netbridge has netbridge in it. It does nothing unless netbridge started it, but run `cargo build` without netbridge before you deploy or copy a program from the target folder.
