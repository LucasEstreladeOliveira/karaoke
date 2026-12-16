//! Lyrics lookup on LRCLIB (https://lrclib.net), a free community database with timed lyrics.

use serde::Deserialize;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    #[serde(default)]
    pub track_name: String,
    #[serde(default)]
    pub artist_name: String,
    #[serde(default)]
    pub album_name: Option<String>,
    #[serde(default)]
    pub duration: Option<f64>,
    #[serde(default)]
    pub synced_lyrics: Option<String>,
    #[serde(default)]
    pub plain_lyrics: Option<String>,
}

pub fn search(query: &str) -> Result<Vec<Hit>, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(std::time::Duration::from_secs(12)))
        .build()
        .into();
    let mut resp = agent
        .get("https://lrclib.net/api/search")
        .query("q", query)
        .header("User-Agent", "LocalKaraoke/0.1")
        .call()
        .map_err(|e| format!("Could not reach LRCLIB: {e}"))?;
    let body = resp.body_mut().read_to_string().map_err(|e| e.to_string())?;
    let mut hits: Vec<Hit> = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    hits.truncate(20);
    Ok(hits)
}
