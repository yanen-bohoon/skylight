use crate::host_source::{Json, ProjectInfo, json_escape, parse_json_strict, parse_projects};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, mpsc};
use std::time::Duration;

struct Lane {
    file: File,
    next: u64,
}

struct Client {
    normal: Mutex<Lane>,
    urgent: Mutex<Lane>,
    waiters: Mutex<HashMap<(bool, u64, u64), mpsc::Sender<Json>>>,
    projects: Vec<ProjectInfo>,
    discovery: (String, String, String),
    selected: Mutex<Option<String>>,
    generation: AtomicU64,
}

static SELECTION: Mutex<()> = Mutex::new(());
static REQUEST: AtomicU64 = AtomicU64::new(0);
static CLIENT: OnceLock<Client> = OnceLock::new();
const LIMIT: usize = 1024 * 1024;

fn read(input: &mut File) -> Option<Json> {
    let mut header = [0; 4];
    input.read_exact(&mut header).ok()?;
    let size = u32::from_le_bytes(header) as usize;
    if !(1..=LIMIT).contains(&size) {
        return None;
    }
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes).ok()?;
    parse_json_strict(std::str::from_utf8(&bytes).ok()?).ok()
}

fn number(obj: &Json, key: &str) -> Option<u64> {
    let value = obj.get(key)?.as_f64()?;
    (value.fract() == 0.0 && (0.0..=9007199254740991.0).contains(&value)).then_some(value as u64)
}

#[cfg(windows)]
pub fn connect() -> Option<()> {
    use std::os::windows::io::FromRawHandle;
    type Handle = *mut std::ffi::c_void;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetStdHandle(id: u32) -> Handle;
        fn SetStdHandle(id: u32, h: Handle) -> i32;
        fn SetHandleInformation(h: Handle, mask: u32, flags: u32) -> i32;
        fn GetFileType(h: Handle) -> u32;
    }
    fn take(id: i32) -> Option<File> {
        // The launcher passes exactly these three pipe ends. Detach them before
        // startup logging or any attempt to create another child.
        unsafe {
            let h = GetStdHandle(id as u32);
            if GetFileType(h) != 3
                || SetHandleInformation(h, 1, 0) == 0
                || SetStdHandle(id as u32, std::ptr::null_mut()) == 0
            {
                return None;
            }
            Some(File::from_raw_handle(h))
        }
    }
    let mut input = take(-10)?;
    let normal = take(-11)?;
    let urgent = take(-12)?;
    let hello = read(&mut input)?;
    if number(&hello, "id")? != 0 || number(&hello, "generation")? != 0 {
        return None;
    }
    let projects = parse_projects(hello.get("result")?.get("value")?);
    let paths = hello.get("result")?.get("value")?.get("discovery")?;
    let discovery = (
        paths.get("directory")?.as_str()?.to_owned(),
        paths.get("instance")?.as_str()?.to_owned(),
        paths.get("pipe")?.as_str()?.to_owned(),
    );
    CLIENT
        .set(Client {
            discovery,
            normal: Mutex::new(Lane {
                file: normal,
                next: 0,
            }),
            urgent: Mutex::new(Lane {
                file: urgent,
                next: 0,
            }),
            waiters: Mutex::new(HashMap::new()),
            projects,
            selected: Mutex::new(None),
            generation: AtomicU64::new(0),
        })
        .ok()?;
    std::thread::spawn(move || {
        let client = CLIENT.get().unwrap();
        while let Some(reply) = read(&mut input) {
            let (Some(id), Some(generation), Some(stop), Some(result)) = (
                number(&reply, "id"),
                number(&reply, "generation"),
                reply.get("stop").and_then(Json::as_bool),
                reply.get("result"),
            ) else {
                break;
            };
            if stop
                && result
                    .get("value")
                    .and_then(|v| v.get("accepted"))
                    .and_then(Json::as_bool)
                    == Some(true)
            {
                continue;
            }
            if let Some(sender) = client
                .waiters
                .lock()
                .unwrap()
                .remove(&(stop, id, generation))
            {
                let _ = sender.send(result.clone());
            }
        }
        client.generation.store(0, Ordering::Release);
        client.waiters.lock().unwrap().clear();
    });
    Some(())
}

pub fn discovery() -> Option<(String, String, String)> {
    CLIENT.get().map(|c| c.discovery.clone())
}
pub fn connected() -> bool {
    CLIENT.get().is_some()
}
pub fn projects() -> Option<Vec<ProjectInfo>> {
    CLIENT.get().map(|c| c.projects.clone())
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
            hub.publish(crate::host_source::HostEvent::PrivateProject {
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
    let client = CLIENT.get().ok_or("private Shell unavailable")?;
    if stop {
        REQUEST.fetch_add(1, Ordering::AcqRel);
        client.generation.store(0, Ordering::Release);
    }
    let mut lane = if stop { &client.urgent } else { &client.normal }
        .lock()
        .map_err(|_| "closed")?;
    let id = lane.next + 1;
    let data = format!(
        r#"{{"id":{id},"generation":{generation},"action":"{}","params":{params}}}"#,
        json_escape(action)
    );
    if data.len() > LIMIT {
        return Err("frame too large".into());
    }
    let key = (stop, id, generation);
    let (sender, receiver) = mpsc::channel();
    client.waiters.lock().unwrap().insert(key, sender);
    lane.next = id;
    let write = lane
        .file
        .write_all(&(data.len() as u32).to_le_bytes())
        .and_then(|_| lane.file.write_all(data.as_bytes()));
    drop(lane);
    let result = write
        .map_err(|e| e.to_string())
        .and_then(|_| receiver.recv_timeout(timeout).map_err(|e| e.to_string()));
    client.waiters.lock().unwrap().remove(&key);
    result
}
