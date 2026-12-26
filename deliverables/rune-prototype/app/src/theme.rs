//! R3（61–62）：壳外观三态（浅色 / 深色 / 跟随系统）+ 持久化 + 系统偏好。
//!
//! 对齐旧 `shell/theme.js:13-14,34-40,46-58,75-84,117-132`：存储键
//! `io-workbench.shell.appearance`，取值 light/dark/system，默认 system；读到什么落什么。
//! Rune 无 localStorage：用一个与旧键同名的小文件（`SKYLIGHT_APPEARANCE_FILE` 可覆盖，测试隔离用）。

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::State;

pub const MODE_LIGHT: usize = 0;
pub const MODE_DARK: usize = 1;
pub const MODE_SYSTEM: usize = 2;

static SYSTEM_DARK: AtomicBool = AtomicBool::new(true);

/// 测试专用：`display::view` 每帧写 `SYSTEM_DARK`，与依赖它的测试共享同一把锁避免全局竞态。
#[cfg(test)]
pub(crate) static SYSTEM_DARK_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn set_system_dark(dark: bool) {
    SYSTEM_DARK.store(dark, Ordering::Relaxed);
}

pub fn system_dark() -> bool {
    SYSTEM_DARK.load(Ordering::Relaxed)
}

/// 当前生效的深色：显式 light/dark 用选择，system 用 `cx.system_dark()`（view 每帧更新缓存）。
pub fn is_dark(s: &State) -> bool {
    if s.appearance_choice == MODE_SYSTEM {
        system_dark()
    } else {
        s.dark
    }
}

pub fn mode_name(mode: usize) -> &'static str {
    match mode {
        MODE_LIGHT => "light",
        MODE_DARK => "dark",
        _ => "system",
    }
}

pub fn mode_from_name(value: &str) -> Option<usize> {
    match value.trim() {
        "light" => Some(MODE_LIGHT),
        "dark" => Some(MODE_DARK),
        "system" => Some(MODE_SYSTEM),
        _ => None,
    }
}

fn state_file() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("SKYLIGHT_APPEARANCE_FILE") {
        let path = path.trim();
        if !path.is_empty() {
            return Some(PathBuf::from(path));
        }
    }
    #[cfg(windows)]
    {
        let base = std::env::var("LOCALAPPDATA").ok().map(PathBuf::from)?;
        Some(base.join("skylight").join("io-workbench.shell.appearance"))
    }
    #[cfg(not(windows))]
    {
        let base = std::env::var("XDG_STATE_HOME")
            .ok()
            .map(PathBuf::from)
            .or_else(|| std::env::var("HOME").ok().map(|h| PathBuf::from(h).join(".local").join("state")))?;
        Some(base.join("skylight").join("io-workbench.shell.appearance"))
    }
}

/// 启动读取：无文件 / 损坏 / 未知值一律回到旧版默认 system。
pub fn load_mode() -> Option<usize> {
    let path = state_file()?;
    let text = std::fs::read_to_string(path).ok()?;
    mode_from_name(&text)
}

/// 切换时持久化：失败不打断本次生效（同旧版 try/catch 语义）。
pub fn save_mode(mode: usize) {
    let Some(path) = state_file() else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(path, mode_name(mode));
}

pub fn initial_color_scheme() -> rune::ColorScheme {
    match load_mode() {
        Some(MODE_LIGHT) => rune::ColorScheme::Light,
        Some(MODE_DARK) => rune::ColorScheme::Dark,
        _ => rune::ColorScheme::System,
    }
}

pub fn color_scheme_for(mode: usize) -> rune::ColorScheme {
    match mode {
        MODE_LIGHT => rune::ColorScheme::Light,
        MODE_DARK => rune::ColorScheme::Dark,
        _ => rune::ColorScheme::System,
    }
}

/// 用户点三选一：改选择 + 立刻应用 + 持久化 + 同步原生 color-scheme。
pub fn choose(s: &mut State, tx: &mut rune::Tx, mode: usize) {
    if mode > MODE_SYSTEM {
        return;
    }
    s.appearance_choice = mode;
    s.dark = match mode {
        MODE_LIGHT => false,
        MODE_DARK => true,
        _ => system_dark(),
    };
    save_mode(mode);
    tx.set_color_scheme(color_scheme_for(mode));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_round_trip_and_unknown_is_default() {
        assert_eq!(mode_from_name("light"), Some(MODE_LIGHT));
        assert_eq!(mode_from_name("dark"), Some(MODE_DARK));
        assert_eq!(mode_from_name("system"), Some(MODE_SYSTEM));
        assert_eq!(mode_from_name("purple"), None);
        assert_eq!(mode_name(MODE_LIGHT), "light");
        assert_eq!(mode_name(MODE_SYSTEM), "system");
    }

    #[test]
    fn system_mode_reads_the_system_preference_and_explicit_wins() {
        let _guard = SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        set_system_dark(false);
        let mut s = State::default();
        s.appearance_choice = MODE_SYSTEM;
        assert!(!is_dark(&s));
        set_system_dark(true);
        assert!(is_dark(&s));
        s.appearance_choice = MODE_LIGHT;
        s.dark = false;
        assert!(!is_dark(&s));
        s.appearance_choice = MODE_DARK;
        s.dark = true;
        assert!(is_dark(&s));
        set_system_dark(true);
    }
}
