use axum::{response::IntoResponse, routing::get, Router};
use std::env;

/// A path of the backend.
fn at(path: &str) -> String {
    env::var("ORIGIN").unwrap() + path
}

async fn checkout() -> impl IntoResponse {
    let first = reqwest::get(at("/json?call=first")).await.unwrap(); // first
    let second = reqwest::get(at("/json?call=second")).await.unwrap(); // second
    let text = format!("{} {}", first.text().await.unwrap(), second.text().await.unwrap());
    ([("x-app", "shop")], text)
}

#[tokio::main]
async fn main() {
    let app = Router::new().route("/checkout", get(checkout));
    let listener = tokio::net::TcpListener::bind(format!("127.0.0.1:{}", env::var("PORT").unwrap())).await.unwrap();
    axum::serve(listener, app).await.unwrap();
}
