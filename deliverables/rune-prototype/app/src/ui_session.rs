use crate::host_source::{
    Json, ProjectInfo, http_request_with, json_escape, parse_json_strict, parse_projects,
};
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

struct Client {
    port: u16,
    token: String,
    selected: Mutex<Option<String>>,
    generation: AtomicU64,
}
static CLIENT: OnceLock<Client> = OnceLock::new();
static SELECTION: Mutex<()> = Mutex::new(());
static REQUEST: AtomicU64 = AtomicU64::new(0);

fn number(obj: &Json, key: &str) -> Option<u64> {
    let value = obj.get(key)?.as_f64()?;
    (value.fract() == 0.0 && (1.0..=9007199254740991.0).contains(&value)).then_some(value as u64)
}

pub fn connect() -> Option<()> {
    let mut data = String::new();
    std::io::stdin().take(1024).read_to_string(&mut data).ok()?;
    let launch = parse_json_strict(&data).ok()?;
    let token = launch.get("token")?.as_str()?;
    if token.len() != 43
        || !token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return None;
    }
    CLIENT
        .set(Client {
            port: u16::try_from(number(&launch, "port")?).ok()?,
            token: token.into(),
            selected: Mutex::new(None),
            generation: AtomicU64::new(0),
        })
        .ok()
}

pub fn connected() -> bool {
    CLIENT.get().is_some()
}
pub fn projects() -> Option<Vec<ProjectInfo>> {
    let result = call(0, "projects", "{}", false, Duration::from_secs(4)).ok()?;
    Some(parse_projects(result.get("value")?))
}
pub fn generation() -> u64 {
    CLIENT
        .get()
        .map_or(0, |c| c.generation.load(Ordering::Acquire))
}
pub fn selected() -> Option<String> {
    if generation() == 0 {
        return None;
    }
    CLIENT.get()?.selected.lock().ok()?.clone()
}

pub fn request_selection(key: String, hub: std::sync::Arc<crate::event_hub::EventHub>) {
    let Some(client) = CLIENT.get() else { return };
    let request = REQUEST.fetch_add(1, Ordering::AcqRel) + 1;
    client.generation.store(0, Ordering::Release);
    std::thread::spawn(move || {
        let Ok(_guard) = SELECTION.lock() else { return };
        if request != REQUEST.load(Ordering::Acquire) {
            return;
        }
        if select(&key) {
            hub.publish(crate::host_source::HostEvent::UiProject {
                key,
                generation: generation(),
            });
        }
    });
}

pub fn select(key: &str) -> bool {
    let Some(client) = CLIENT.get() else {
        return false;
    };
    client.generation.store(0, Ordering::Release);
    let request = REQUEST.load(Ordering::Acquire);
    let params = format!(r#"{{"key":"{}"}}"#, json_escape(key));
    let Ok(result) = call(0, "select", &params, false, Duration::from_secs(4)) else {
        return false;
    };
    let Some(value) = result.get("value") else {
        return false;
    };
    if value.get("projectKey").and_then(Json::as_str) != Some(key) {
        return false;
    }
    let Some(next) = number(value, "generation") else {
        return false;
    };
    if request != REQUEST.load(Ordering::Acquire) {
        return false;
    }
    *client.selected.lock().unwrap() = Some(key.to_owned());
    client.generation.store(next, Ordering::Release);
    true
}

pub fn call(
    generation: u64,
    action: &str,
    params: &str,
    stop: bool,
    timeout: Duration,
) -> Result<Json, String> {
    let client = CLIENT.get().ok_or("UI session unavailable")?;
    let path = if stop {
        REQUEST.fetch_add(1, Ordering::AcqRel);
        client.generation.store(0, Ordering::Release);
        "/ui/stop"
    } else {
        "/ui/session"
    };
    let body = format!(
        r#"{{"generation":{generation},"action":"{}","params":{params}}}"#,
        json_escape(action)
    );
    let (_, response) = http_request_with(
        "127.0.0.1",
        client.port,
        "POST",
        path,
        Some(&client.token),
        Some(&body),
        timeout,
    )?;
    parse_json_strict(&response).map_err(|_| "Invalid UI response".into())
}
