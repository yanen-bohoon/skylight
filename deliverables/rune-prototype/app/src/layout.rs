//! 明窗启动体验：布局持久化与首帧恢复。
//!
//! 保存上次窗口布局：侧栏展开/宽度、选中会话 id、打开的 tab 会话 id、分栏会话 id 与方向、
//! 窗口尺寸。存储与外观主题同一风格（`LOCALAPPDATA/skylight` 或 `SKYLIGHT_HOME` 隔离目录），
//! `SKYLIGHT_LAYOUT_FILE` 可覆盖（测试隔离）。读取损坏/缺失一律回默认值，不阻塞启动。

use std::path::PathBuf;

use crate::host_source::Json;
use crate::State;

const DEFAULT_WIDTH: f32 = 302.0;
const MIN_WIDTH: f32 = 240.0;
const MAX_WIDTH: f32 = 560.0;
const DEFAULT_WINDOW: (f32, f32) = (1280.0, 820.0);
const MIN_WINDOW: (f32, f32) = (1024.0, 640.0);
const MAX_WINDOW: f32 = 8192.0;

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Layout {
    pub sidebar_open: bool,
    pub sidebar_width: f32,
    pub selected: Option<String>,
    pub tabs: Vec<String>,
    pub split: Option<String>,
    pub split_vertical: bool,
    pub window: Option<(f32, f32)>,
}

impl Default for Layout {
    fn default() -> Self {
        Self {
            sidebar_open: true,
            sidebar_width: DEFAULT_WIDTH,
            selected: None,
            tabs: Vec::new(),
            split: None,
            split_vertical: false,
            window: None,
        }
    }
}

impl Layout {
    /// 归一化：宽度夹在 240..560；会话 id 去空/去重；选中会话必在 tab 中；
    /// 分栏不能等于选中会话且必须在 tab 中；无分栏时清掉方向；窗口尺寸非法则丢弃。
    pub(crate) fn sanitize(mut self) -> Self {
        if !self.sidebar_width.is_finite() {
            self.sidebar_width = DEFAULT_WIDTH;
        }
        self.sidebar_width = self.sidebar_width.clamp(MIN_WIDTH, MAX_WIDTH).round();
        let mut tabs = Vec::new();
        for id in self.tabs.drain(..) {
            let id = id.trim().to_string();
            if !id.is_empty() && !tabs.contains(&id) {
                tabs.push(id);
            }
        }
        self.tabs = tabs;
        self.selected = self
            .selected
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty());
        if let Some(selected) = self.selected.clone() {
            if !self.tabs.contains(&selected) {
                self.tabs.insert(0, selected);
            }
        } else if let Some(first) = self.tabs.first().cloned() {
            self.selected = Some(first);
        }
        self.split = self
            .split
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty());
        if let Some(split) = &self.split {
            if self.selected.as_deref() == Some(split.as_str()) || !self.tabs.contains(split) {
                self.split = None;
            }
        }
        if self.split.is_none() {
            self.split_vertical = false;
        }
        self.window = self.window.and_then(|(w, h)| {
            if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 {
                Some((
                    w.clamp(MIN_WINDOW.0, MAX_WINDOW),
                    h.clamp(MIN_WINDOW.1, MAX_WINDOW),
                ))
            } else {
                None
            }
        });
        self
    }
}

/// 布局文件路径：`SKYLIGHT_LAYOUT_FILE` 覆盖；否则与 Host 状态目录/外观文件同风格。
pub(crate) fn path() -> Option<PathBuf> {
    if let Ok(value) = std::env::var("SKYLIGHT_LAYOUT_FILE") {
        let value = value.trim();
        if !value.is_empty() {
            return Some(PathBuf::from(value));
        }
    }
    let configured = std::env::var("SKYLIGHT_HOME")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("IO_WORKBENCH_HOME")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        });
    if let Some(base) = configured {
        return Some(
            PathBuf::from(base)
                .join("skylight")
                .join("io-workbench.shell.layout"),
        );
    }
    #[cfg(windows)]
    {
        let base = std::env::var("LOCALAPPDATA")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var("USERPROFILE")
                    .ok()
                    .map(|value| PathBuf::from(value).join("AppData").join("Local"))
            })?;
        Some(base.join("skylight").join("io-workbench.shell.layout"))
    }
    #[cfg(not(windows))]
    {
        let base = std::env::var("XDG_STATE_HOME")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var("HOME")
                    .ok()
                    .map(|home| PathBuf::from(home).join(".local").join("state"))
            })?;
        Some(base.join("skylight").join("io-workbench.shell.layout"))
    }
}

pub(crate) fn load_from(file: &std::path::Path) -> Option<Layout> {
    let text = std::fs::read_to_string(file).ok()?;
    let value = crate::host_source::parse_json(&text).ok()?;
    if !matches!(value, Json::Object(_)) {
        return None;
    }
    let mut layout = Layout::default();
    if let Some(value) = value.get("sidebarOpen").and_then(Json::as_bool) {
        layout.sidebar_open = value;
    }
    if let Some(value) = value.get("sidebarWidth").and_then(Json::as_f64) {
        layout.sidebar_width = value as f32;
    }
    if let Some(value) = value.get("selected").and_then(Json::as_str) {
        layout.selected = Some(value.to_string());
    }
    if let Some(items) = value.get("tabs").and_then(Json::as_array) {
        layout.tabs = items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_string))
            .collect();
    }
    if let Some(value) = value.get("split").and_then(Json::as_str) {
        layout.split = Some(value.to_string());
    }
    if let Some(value) = value.get("splitVertical").and_then(Json::as_bool) {
        layout.split_vertical = value;
    }
    if let Some(window) = value.get("window") {
        let w = window.get("w").and_then(Json::as_f64);
        let h = window.get("h").and_then(Json::as_f64);
        if let (Some(w), Some(h)) = (w, h) {
            layout.window = Some((w as f32, h as f32));
        }
    }
    Some(layout.sanitize())
}

pub(crate) fn load() -> Option<Layout> {
    load_from(&path()?)
}

pub(crate) fn to_json(layout: &Layout) -> String {
    let escape = crate::host_source::json_escape;
    let opt = |value: &Option<String>| match value {
        Some(value) if !value.is_empty() => format!("\"{}\"", escape(value)),
        _ => "null".to_string(),
    };
    let tabs: Vec<String> = layout
        .tabs
        .iter()
        .map(|id| format!("\"{}\"", escape(id)))
        .collect();
    let window = match layout.window {
        Some((w, h)) => format!("{{\"w\":{w:.1},\"h\":{h:.1}}}"),
        None => "null".to_string(),
    };
    format!(
        "{{\"v\":1,\"sidebarOpen\":{},\"sidebarWidth\":{:.1},\"selected\":{},\"tabs\":[{}],\"split\":{},\"splitVertical\":{},\"window\":{}}}\n",
        layout.sidebar_open,
        layout.sidebar_width,
        opt(&layout.selected),
        tabs.join(","),
        opt(&layout.split),
        layout.split_vertical,
        window
    )
}

/// 是否启用布局持久化：仅生产 Host 入口（非旧隔离路径、非测试）启用；
/// 场景/夹具与测试不读写用户布局文件（`initial_window_size` 与 `State::default` 共用）。
pub(crate) fn enabled(host_mode: bool, host_legacy: bool, test: bool) -> bool {
    host_mode && !host_legacy && !test
}

pub(crate) fn save_to(file: &std::path::Path, layout: &Layout) -> bool {
    let Some(parent) = file.parent() else {
        return false;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return false;
    }
    let text = to_json(&layout.clone().sanitize());
    let name = file
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("layout");
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = file.with_file_name(format!("{name}.tmp-{}-{seq}", std::process::id()));
    if std::fs::write(&tmp, text.as_bytes()).is_ok() && std::fs::rename(&tmp, file).is_ok() {
        return true;
    }
    let _ = std::fs::remove_file(&tmp);
    std::fs::write(file, text.as_bytes()).is_ok()
}

pub(crate) fn save(layout: &Layout) -> bool {
    path().is_some_and(|file| save_to(&file, layout))
}

pub(crate) fn initial_window_size(layout_enabled: bool) -> (f32, f32) {
    if !layout_enabled {
        return DEFAULT_WINDOW;
    }
    load().and_then(|layout| layout.window).unwrap_or(DEFAULT_WINDOW)
}

pub(crate) const DEFAULT_WINDOW_SIZE: (f32, f32) = DEFAULT_WINDOW;

/// 把持久化布局应用到启动状态（Host 确认前先按未知态展示这些会话 id）。
pub(crate) fn apply(s: &mut State, layout: &Layout) {
    let layout = layout.clone().sanitize();
    s.sidebar_open = layout.sidebar_open;
    s.sidebar_width = layout.sidebar_width;
    s.sidebar_drag_base = layout.sidebar_width;
    s.host_tabs = layout.tabs.clone();
    s.host_selected = layout.selected.clone();
    s.host_split = layout.split.clone();
    s.host_split_vertical = layout.split_vertical;
    let open = layout.selected.is_some();
    s.selected = open;
    s.tab_open = open;
    s.layout_window
        .set(layout.window.unwrap_or(DEFAULT_WINDOW));
    s.layout_saved = layout;
}

/// 当前状态对应的布局快照（用于防抖保存与恢复对账）。
pub(crate) fn snapshot(s: &State, window: (f32, f32)) -> Layout {
    Layout {
        sidebar_open: s.sidebar_open,
        sidebar_width: s.sidebar_width,
        selected: s.host_selected.clone(),
        tabs: s.host_tabs.clone(),
        split: s.host_split.clone(),
        split_vertical: s.host_split_vertical,
        window: (window.0.is_finite() && window.1.is_finite() && window.0 > 0.0 && window.1 > 0.0)
            .then_some(window),
    }
}

/// 关窗/退出兜底：同步落盘一次，避免防抖窗口内的最后一次改动丢失。
pub(crate) fn persist(s: &mut State) {
    if !s.layout_enabled {
        return;
    }
    let Some(file) = path() else {
        return;
    };
    let layout = snapshot(s, s.layout_window.get()).sanitize();
    if save_to(&file, &layout) {
        s.layout_saved = layout;
    }
    s.layout_write_at = 0.0;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "rune-layout-{}-{name}-{}.json",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ))
    }

    #[test]
    fn round_trip_preserves_layout_fields() {
        let file = temp_file("round-trip");
        let layout = Layout {
            sidebar_open: false,
            sidebar_width: 360.0,
            selected: Some("s2".into()),
            tabs: vec!["s1".into(), "s2".into(), "s3".into()],
            split: Some("s3".into()),
            split_vertical: true,
            window: Some((1440.0, 900.0)),
        };
        assert!(save_to(&file, &layout));
        let loaded = load_from(&file).expect("layout loads");
        assert_eq!(loaded, layout);
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn missing_or_corrupt_file_falls_back_to_defaults() {
        let file = temp_file("corrupt");
        assert!(load_from(&file).is_none(), "缺失文件返回 None 用默认布局");
        std::fs::write(&file, "{not-json").unwrap();
        assert!(load_from(&file).is_none(), "损坏 JSON 返回 None");
        std::fs::write(&file, "[]").unwrap();
        assert!(load_from(&file).is_none(), "非对象根返回 None");
        // 字段类型错误：坏字段回落默认，其余字段仍可用。
        std::fs::write(
            &file,
            r#"{"sidebarOpen":"yes","sidebarWidth":9999,"selected":"","tabs":["a","a",""],"split":"a","splitVertical":true,"window":{"w":"x","h":2}}"#,
        )
        .unwrap();
        let loaded = load_from(&file).expect("object root");
        assert!(loaded.sidebar_open, "坏 bool 回落默认 true");
        assert_eq!(loaded.sidebar_width, MAX_WIDTH, "宽度夹到 560");
        assert_eq!(loaded.tabs, vec!["a".to_string()]);
        assert_eq!(loaded.selected.as_deref(), Some("a"), "空选中回落首个 tab");
        assert_eq!(loaded.split, None, "分栏等于选中会话时丢弃");
        assert!(!loaded.split_vertical, "无分栏时方向清零");
        assert_eq!(loaded.window, None, "非法窗口尺寸丢弃");
        let _ = std::fs::remove_file(&file);
    }

    #[test]
    fn sanitize_keeps_selected_in_tabs_and_drops_invalid_split() {
        let layout = Layout {
            sidebar_open: true,
            sidebar_width: 100.0,
            selected: Some("b".into()),
            tabs: vec!["a".into(), "b".into(), "b".into()],
            split: Some("zzz".into()),
            split_vertical: true,
            window: Some((10.0, 10.0)),
        }
        .sanitize();
        assert_eq!(layout.sidebar_width, MIN_WIDTH);
        assert_eq!(layout.tabs, vec!["a".to_string(), "b".to_string()]);
        assert_eq!(layout.selected.as_deref(), Some("b"));
        assert_eq!(layout.split, None);
        assert!(!layout.split_vertical);
        assert_eq!(layout.window, Some(MIN_WINDOW));

        let layout = Layout {
            selected: Some("only".into()),
            tabs: vec!["a".into()],
            ..Default::default()
        }
        .sanitize();
        assert_eq!(layout.tabs, vec!["only".to_string(), "a".to_string()], "选中会话补进 tab 首位");
        assert_eq!(layout.selected.as_deref(), Some("only"));
    }

    #[test]
    fn apply_restores_unknown_layout_and_snapshot_round_trips() {
        let mut s = State::default();
        s.host_mode = true;
        let layout = Layout {
            sidebar_open: true,
            sidebar_width: 420.0,
            selected: Some("s2".into()),
            tabs: vec!["s1".into(), "s2".into(), "s3".into()],
            split: Some("s3".into()),
            split_vertical: true,
            window: Some((1360.0, 860.0)),
        };
        apply(&mut s, &layout);
        assert_eq!(s.sidebar_width, 420.0);
        assert_eq!(s.host_tabs, vec!["s1", "s2", "s3"]);
        assert_eq!(s.host_selected.as_deref(), Some("s2"));
        assert_eq!(s.host_split.as_deref(), Some("s3"));
        assert!(s.host_split_vertical);
        assert!(s.selected && s.tab_open, "恢复选中后首帧直接显示标签/内容骨架");
        assert_eq!(s.layout_window.get(), (1360.0, 860.0));
        assert_eq!(snapshot(&s, s.layout_window.get()), layout);
    }

    #[test]
    fn layout_isolation_predicate_and_initial_window_size() {
        // 仅生产 Host 入口启用布局；场景/夹具/旧隔离路径/测试一律关闭。
        assert!(enabled(true, false, false));
        assert!(!enabled(true, false, true), "cfg(test) 下不启用");
        assert!(!enabled(true, true, false), "host_legacy 不启用");
        assert!(!enabled(false, false, false), "场景/夹具（host_mode=false）不启用");
        assert_eq!(initial_window_size(false), DEFAULT_WINDOW_SIZE, "未启用时不读用户布局文件");
    }

    #[test]
    fn concurrent_save_to_uses_unique_temp_files_and_keeps_valid_layout() {
        let file = temp_file("concurrent");
        let layout = Layout {
            sidebar_open: true,
            sidebar_width: 400.0,
            selected: Some("s2".into()),
            tabs: vec!["s1".into(), "s2".into()],
            ..Default::default()
        };
        let mut threads = Vec::new();
        for _ in 0..4 {
            let file = file.clone();
            let layout = layout.clone();
            threads.push(std::thread::spawn(move || save_to(&file, &layout)));
        }
        for thread in threads {
            assert!(thread.join().unwrap());
        }
        assert_eq!(load_from(&file).expect("有效布局"), layout.sanitize());
        let _ = std::fs::remove_file(&file);
    }

}
