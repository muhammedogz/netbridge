use rocket::{get, launch, routes, Responder};
use std::env;

#[derive(Responder)]
struct Told {
    text: String,
    app: rocket::http::Header<'static>,
}

/// A path of the backend.
fn at(path: &str) -> String {
    env::var("ORIGIN").unwrap() + path
}

#[get("/checkout")]
async fn checkout() -> Told {
    let first = reqwest::get(at("/json?call=first")).await.unwrap(); // first
    let second = reqwest::get(at("/json?call=second")).await.unwrap(); // second
    let text = format!("{} {}", first.text().await.unwrap(), second.text().await.unwrap());
    Told { text, app: rocket::http::Header::new("x-app", "shop") }
}

#[launch]
fn app() -> _ {
    let port: u16 = env::var("PORT").unwrap().parse().unwrap();
    rocket::custom(rocket::Config::figment().merge(("port", port))).mount("/", routes![checkout])
}
