# Rust

netbridge shows the HTTP and gRPC calls of a Rust app, with nothing to add to your code or your `Cargo.toml`.

```bash
npx netbridge cargo run
npx netbridge cargo watch -x run
npx netbridge --keep-open cargo test
npx netbridge sh -c "cargo build && ./target/debug/shop"
```

`npx` needs [Node.js](https://nodejs.org) 18 or later on your machine. Your app doesn't.

This works on Linux and macOS, from Rust 1.79 on. With an older one your app runs without netbridge. A call shows up with its headers, its bodies and the lines of your code it came from. Mock rules apply to all calls but gRPC.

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
| Axum 0.8 | `npx netbridge cargo run` or `npx netbridge cargo watch -x run` |
| Actix Web 4 | `npx netbridge cargo run` or `npx netbridge cargo watch -x run` |
| Rocket 0.5 | `npx netbridge cargo run` or `npx netbridge cargo watch -x run` |

An Actix handler that is done can still stream its body. Calls that are made by then stand on their own, not under the request.

## How it works

A Rust program loads nothing at startup, so netbridge has to be there when cargo builds it. It gives cargo a `RUSTC_WRAPPER`, which has rustc compile changed copies of up to nine crates: hyper, hyper-util, reqwest, tokio, tonic, ureq, actix-http, awc and curl. The copies are in your target folder. Your project, your `Cargo.lock` and the crates that cargo has downloaded stay as they are. If you have a `RUSTC_WRAPPER` of your own, such as sccache, netbridge has that one start the compiler.

What `cargo install` builds has no netbridge in it. The same goes for all commands but `build`, `run`, `test`, `bench`, `check`, `clippy`, `doc`, `rustc` and the like, and the aliases for them.

The first run under netbridge compiles all the crates of your app once more, which can take minutes. Both builds then stay in your target folder, next to each other, so changing between `cargo run` with and without netbridge only links your program again. The folder gets up to twice as big. If a changed copy doesn't compile, your build goes on with the original crate.

## Limits

- A program that is there already, such as one from `cargo install`, runs without netbridge. It has to be built under netbridge.
- A program that you build under netbridge has netbridge in it. It does nothing unless netbridge started it, but run `cargo build` without netbridge before you deploy or copy a program from the target folder.
- A `rustc-wrapper` in a `.cargo/config.toml` counts if netbridge starts in that project. netbridge doesn't see one in a subfolder that a script goes to.
- Windows isn't covered yet. Your app runs there without netbridge.
- Calls with ureq 2, awc, which is the client of Actix, and the curl crate, which isahc uses too, don't show up. netbridge names such a client above the list once your app makes a call with it.
- On Linux, calls with the curl crate do show up if your program uses the `libcurl.so` of the system and you start the program itself, as in `npx netbridge ./target/debug/app`. The limits of [C and C++](c.md) apply to them.
- Calls with ureq stand on their own, not under the request they were made for.
- gRPC messages show up with the numbers of their fields, as the names aren't in the program.
- The lines of a call come from the debug info. A build without it, such as `cargo run --release`, has calls without lines.
- netbridge reads the debug info when the app is quiet. A call from a new place in your code waits if it goes out at that moment, usually for a few milliseconds. After 200 it goes out without its lines. So do the last calls of a program that ends while netbridge still reads the debug info.
- A call shows up up to a second later than it was made, the first time it comes from that place. A program that ends by a signal or `abort` can miss its last calls.
- A program that forks waits for the lines of a call if netbridge is just looking for them. That takes about a tenth of a second in a large program, and longer the first time on a machine that has much to do.
- A task belongs to the request whose handler started it, for as long as it runs. If a handler starts one that then works for all requests, its calls stand under the first one. Calls from a thread of your own, made with `std::thread`, stand on their own.
- With tokio's clock paused, as in some tests, a call blocks its thread while it waits for a mock rule. That keeps the clock from moving.
- If a mock rule answers, netbridge reads the body of the request for two seconds at most.
- If your `Cargo.toml` takes one of these crates from a folder of yours, that crate stays as it is.
- With `cargo test`, the calls of all tests are in one list. The program ends after the tests, so use `--keep-open` to look at them.
