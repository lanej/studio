use reqwest::get as http_get;
async fn quote() -> Result<reqwest::Response, reqwest::Error> {
    http_get("https://inventory.example/availability").await?;
    http_get("https://pricing.example/quote").await
}
