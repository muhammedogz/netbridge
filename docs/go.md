# Go

netbridge shows the HTTP and gRPC calls of a Go program, with nothing to add to your code or your `go.mod`.

```bash
netbridge -- go run .
netbridge -- air
netbridge --keep-open -- go test ./...
netbridge -- sh -c "go build -o /tmp/shop . && /tmp/shop"
```

This works from Go 1.22 on, on Linux and macOS. netbridge captures:

- calls through `net/http`, over HTTP/1.1 and HTTP/2, with `http.Client` or a transport of your own. SDKs that use `net/http` are in the list too
- calls through `golang.org/x/net/http2`
- calls through grpc-go, with their messages, metadata and status
- the requests that a server gets, from `net/http`, grpc-go and fasthttp

A call shows up with its headers, bodies and the lines of your code it came from, as on Node. It stands under the request it was made for, also when another goroutine makes it. Mock rules apply to calls through `net/http`.

## How it works

Go programs load nothing at startup, so netbridge has to be there when yours is built. It puts a small `go` in front of the real one in the `PATH` of your command. For `go run`, `go build` and `go test` that one adds an `-overlay` flag, with which Go compiles changed copies of a few files of its standard library. Your Go installation and your project stay as they are. The copies are in `~/.cache/netbridge/go` (`~/Library/Caches/netbridge/go` on macOS), and you can delete them at any time.

The first run after you install or update Go or netbridge compiles the standard library again, which can take a minute or more. If anything about this fails, your command runs without netbridge.

## With your framework

| Framework | Command |
| --- | --- |
| Gin | `netbridge -- go run .` or `netbridge -- air` |
| Echo | `netbridge -- go run .` or `netbridge -- air` |
| chi | `netbridge -- go run .` or `netbridge -- air` |
| Fiber | `netbridge -- go run .` or `netbridge -- air` |

Install air as a program (`go install github.com/air-verse/air@latest`). When Go itself starts it, as with `go run github.com/air-verse/air@latest` or `go tool air`, your app runs without netbridge: Go puts its own folder first in the `PATH` there.

Fiber is built on fasthttp: netbridge shows the requests that it gets, but not the calls that you make with Fiber's own client. Use `net/http` for those that you want to see.

## Limits

- A program that was built before runs without netbridge. Build it under netbridge, as in the last command above.
- A program that you build under netbridge has netbridge in it. It does nothing unless netbridge started it, but build what you deploy without.
- Windows isn't supported yet. Your program runs without netbridge there.
- netbridge has to find `go` in the `PATH`. A script that calls Go by its full path runs without netbridge, and so can a version manager that puts its own Go in front, such as asdf with the shim of a tool. The same goes for programs that `go run`, `go tool` or `go generate` start, when these call Go again.
- `go test` needs Go 1.24. On Go 1.22 and 1.23 it runs without netbridge, unless you add `-vet=off`.
- `go test` also runs without netbridge when `-coverpkg` names packages outside of your module.
- These run without netbridge: `go install`, builds for another system or architecture, builds with `-toolexec` or `-linkshared`, and build modes that don't make a program.
- Calls with the client of fasthttp don't show up.
- With `-mod=mod`, `-modfile` or `go run program@version`, calls through grpc-go, `golang.org/x/net/http2` and the servers of fasthttp don't show up.
- Mock rules don't apply to gRPC.
- A function that `time.AfterFunc` starts doesn't know the request it belongs to. Pass the context of the request to its calls.
- A program that loads plugins (`plugin.Open`) needs them built under netbridge too.
