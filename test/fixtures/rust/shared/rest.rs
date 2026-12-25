//! What both apps do that isn't a matter of the client: how they end, and what
//! they do with a netbridge that is slow, broken or gone.
use crate::cases::{origin, own, short, why, Result};
use futures_util::{stream, StreamExt};
use std::{env, io::BufRead, process, time::{Duration, Instant}};

async fn get(path: &str, name: &str) -> String {
    match reqwest::get(origin(path, name)).await {
        Ok(res) => format!("{} {}", res.status().as_u16(), short(res.text().await.unwrap_or_else(|error| why(&error)))),
        Err(error) => why(&error),
    }
}

/// Ways for a process to end.
pub async fn ends(way: &str) {
    println!("{}", get("/json", "before").await);
    match way {
        "ByItself" => {}
        "WithACode" => process::exit(3),
        "ByAPanic" => panic!("oops"),
        "ByAPanicInAThread" => println!("{:?}", std::thread::spawn(|| panic!("oops")).join().is_err()),
        "AtOnce" => process::abort(),
        "WithACallNobodyWaitsFor" => {
            tokio::spawn(get("/slow?times=100", "forgotten"));
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        "WithAThreadThatGoesOn" => {
            std::thread::spawn(|| loop {
                std::thread::sleep(Duration::from_millis(10));
            });
        }
        "ByASignal" => {
            println!("waiting");
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
        "AfterASignal" => {
            println!("waiting");
            tokio::signal::ctrl_c().await.unwrap();
            println!("{}", get("/json", "at-the-end").await);
        }
        _ => panic!("{way}?"),
    }
}

/// With mock rules: what the app gets, and whether that took longer than a second.
pub async fn mocks() {
    let client = reqwest::Client::new();
    let base = env::var("ORIGIN").unwrap();
    for (name, url) in [
        ("answer", format!("{base}/answer")),
        ("nowhere", "http://nowhere.test/items".into()),
        ("refuse", format!("{base}/refuse")),
        ("refuse-late", format!("{base}/refuse?late")),
        ("late", format!("{base}/echo?late")),
        ("moved", format!("{base}/gone")),
        ("real", format!("{base}/echo?real")),
    ] {
        let since = Instant::now();
        let result = match client.post(url).body("sent").send().await {
            Ok(res) => format!("{} {:?} {}", res.status().as_u16(), res.headers().get("x-mock").cloned(), res.text().await.unwrap()),
            Err(error) => format!("{} connect: {}", why(&error), error.is_connect()),
        };
        println!("rq {name} {} {result}", if since.elapsed() > Duration::from_secs(1) { "late" } else { "in time" });
    }
    let head = client.head(format!("{base}/answer?head")).send().await.unwrap();
    println!("rq head {} {}", head.status().as_u16(), head.bytes().await.unwrap().len());
    let parts = stream::iter([std::io::Result::Ok("sent")]).chain(stream::pending());
    let endless = client.post(format!("{base}/answer?endless")).body(reqwest::Body::wrap_stream(parts)).send();
    println!("rq endless {:?}", tokio::time::timeout(Duration::from_secs(8), endless).await.map(|res| res.unwrap().status().as_u16()));
    let late = client.get(format!("{base}/json?late")).timeout(Duration::from_millis(200)).send().await;
    println!("rq too-late {}", late.is_err_and(|error| error.is_timeout()));
}

pub async fn others(what: &str, arg: Option<&String>) -> Result<()> {
    match what {
        // Many at the same time.
        "storm" => {
            let client = reqwest::Client::new();
            let calls = (0..300).map(|n| {
                let call = client.post(origin("/echo", &n.to_string())).body(format!("body {n}"));
                tokio::spawn(async move { call.send().await?.text().await })
            });
            let mut done = 0;
            for call in calls.collect::<Vec<_>>() {
                done += call.await??.contains("body") as u32;
            }
            println!("{done}");
        }
        // A long body, there and back.
        "long" => {
            let size = arg.unwrap().parse()?;
            println!("{}", reqwest::Client::new().post(origin("/echo", "long")).body("x".repeat(size)).send().await?.text().await?.len());
        }
        // A server that says something strange.
        "odd" => {
            for name in ["more", "cut", "chunks", "nonsense", "switch", "silent"] {
                let result = async { reqwest::get(format!("http://127.0.0.1:{}/{name}", arg.unwrap())).await?.text().await };
                println!("{name} {}", result.await.unwrap_or_else(|error| why(&error)).replace(arg.unwrap().as_str(), "PORT"));
            }
        }
        // Calls netbridge itself.
        "own" => {
            if let Ok(port) = env::var("NETBRIDGE_PORT") {
                for host in ["127.0.0.1", "localhost"] {
                    reqwest::get(format!("http://{host}:{port}/api/requests")).await?.text().await?;
                }
            }
            println!("done");
        }
        // One call, two more after a line on stdin, and then it stays until the next.
        "slow" => {
            let mut lines = std::io::stdin().lock().lines();
            let body = "x".repeat(arg.unwrap().parse()?);
            let send = |name: &'static str| {
                let call = reqwest::Client::new().post(origin("/echo", name)).body(body.clone());
                async move { call.send().await.map_or_else(|error| why(&error), |res| res.status().as_u16().to_string()) }
            };
            println!("{}", send("mocked").await);
            lines.next();
            let since = Instant::now();
            let results = [send("two").await, send("three").await];
            println!("{} {}", results.join(" "), if since.elapsed() < Duration::from_millis(1500) { "at once" } else { "late" });
            lines.next();
        }
        // Goes on after netbridge has ended: until there is a file with this name.
        "goesOn" => {
            let dir = arg.unwrap();
            let told = format!("{dir}/told");
            let first = reqwest::get(origin("/json", "mocked")).await?.status().as_u16();
            std::fs::write(&told, format!("{first}\n"))?;
            while !std::path::Path::new(&format!("{dir}/gone")).exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let since = Instant::now();
            let mut all = vec![];
            for _ in 0..5 {
                all.push(reqwest::get(origin("/json", "mocked")).await?.status().as_u16().to_string());
            }
            let how = if since.elapsed() < Duration::from_secs(1) { "at once" } else { "late" };
            std::fs::write(&told, format!("{first}\n{}\n{how}\n", all.join(" ")))?;
        }
        // The server, for as long as it is wanted.
        "serve" => {
            println!("listening {}", own("", "").rsplit(':').next().unwrap());
            std::future::pending::<()>().await;
        }
        _ => panic!("{what}?"),
    }
    Ok(())
}
