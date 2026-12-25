use actix_web::{get, App, HttpResponse, HttpServer, Responder};
use std::env;

/// A path of the backend.
fn at(path: &str) -> String {
    env::var("ORIGIN").unwrap() + path
}

#[get("/checkout")]
async fn checkout() -> impl Responder {
    let first = reqwest::get(at("/json?call=first")).await.unwrap(); // first
    let second = reqwest::get(at("/json?call=second")).await.unwrap(); // second
    let text = format!("{} {}", first.text().await.unwrap(), second.text().await.unwrap());
    HttpResponse::Ok().insert_header(("x-app", "shop")).body(text)
}

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    let port = env::var("PORT").unwrap().parse().unwrap();
    HttpServer::new(|| App::new().service(checkout)).bind(("127.0.0.1", port))?.run().await
}
