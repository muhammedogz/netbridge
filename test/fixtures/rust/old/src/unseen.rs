//! Calls with clients that netbridge can't see.
use crate::cases::origin;
use curl::{easy::Easy, multi::Multi};
use std::{error::Error, time::Duration};

fn easy(name: &'static str) -> Result<Easy, curl::Error> {
    let mut easy = Easy::new();
    easy.url(&origin("/json", name))?;
    easy.write_function(move |data| {
        println!("{name} {}", String::from_utf8_lossy(data));
        Ok(data.len())
    })?;
    Ok(easy)
}

pub fn run() -> Result<(), Box<dyn Error + Send + Sync>> {
    for _ in 0..2 {
        println!("ureq {}", ureq::get(&origin("/json", "ureq")).call()?.into_string()?);
    }
    easy("curl")?.perform()?;
    let multi = Multi::new();
    let _handle = multi.add(easy("multi")?)?;
    while multi.perform()? > 0 {
        multi.wait(&mut [], Duration::from_millis(100))?;
    }
    actix_rt::System::new().block_on(async {
        let mut response = awc::Client::default().get(origin("/json", "awc")).send().await.map_err(|error| error.to_string())?;
        println!("awc {}", String::from_utf8_lossy(&response.body().await?));
        Ok(())
    })
}
