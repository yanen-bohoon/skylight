//! 最小终端回放：读固定的 Skylight `TerminalScreen` 快照录制，只画一行只读文本。
//!
//! 录制由 `scripts/make-terminal-recording.mjs` 用产品 Host 的 `host/terminal-screen.js`
//! （headless xterm 镜像）对固定输入字节生成，见 `fixtures/terminal-screen-recording.json`。
//! 本模块只做只读解析与取行；完整终端能力（输入/PTY/altScreen/VT 解析）明确延期，不在本原型范围。

use crate::host_source::{Json, parse_json};

pub struct Recording {
    pub cols: usize,
    pub rows: usize,
    pub alt_screen: bool,
    pub lines: Vec<String>,
}

const RECORDING_JSON: &str = include_str!("../fixtures/terminal-screen-recording.json");

/// 读取并解析随 crate 固定携带的 TerminalScreen 录制。
pub fn load_recording() -> Recording {
    match parse_recording(RECORDING_JSON) {
        Ok(recording) => recording,
        Err(_) => Recording {
            cols: 0,
            rows: 0,
            alt_screen: false,
            lines: Vec::new(),
        },
    }
}

fn parse_recording(text: &str) -> Result<Recording, String> {
    let root = parse_json(text)?;
    let snapshot = root.get("snapshot").ok_or("缺少 snapshot")?;
    let cols = snapshot
        .get("cols")
        .and_then(Json::as_f64)
        .unwrap_or(0.0)
        .max(0.0) as usize;
    let rows = snapshot
        .get("rows")
        .and_then(Json::as_f64)
        .unwrap_or(0.0)
        .max(0.0) as usize;
    let alt_screen = snapshot
        .get("altScreen")
        .and_then(Json::as_bool)
        .unwrap_or(false);
    let lines = snapshot
        .get("lines")
        .and_then(Json::as_array)
        .ok_or("缺少 snapshot.lines")?
        .iter()
        .map(|value| value.as_str().unwrap_or_default().to_string())
        .collect();
    Ok(Recording {
        cols,
        rows,
        alt_screen,
        lines,
    })
}

/// 只读回放选定的可见行：取录制快照里最后一条非空可见行（光标所在输出行）。
pub fn display_line(lines: &[String]) -> String {
    lines
        .iter()
        .rev()
        .find(|line| !line.trim().is_empty())
        .cloned()
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_recording_loads_with_fixed_snapshot() {
        let recording = load_recording();
        assert!(recording.cols > 0 && recording.rows > 0);
        assert!(!recording.lines.is_empty());
        assert!(recording.lines.iter().any(|line| line.contains("skylight-terminal-replay")));
        let shown = display_line(&recording.lines);
        assert!(!shown.trim().is_empty());
    }

    #[test]
    fn display_line_takes_last_non_empty_and_parse_reports_missing_fields() {
        let lines = vec![
            "first".to_string(),
            "  ".to_string(),
            "last".to_string(),
            "".to_string(),
        ];
        assert_eq!(display_line(&lines), "last");
        assert_eq!(display_line(&[]), "");
        let parsed = parse_recording(r#"{"snapshot":{"cols":80,"rows":2,"altScreen":true,"lines":["a",""]}}"#).unwrap();
        assert_eq!((parsed.cols, parsed.rows, parsed.alt_screen), (80, 2, true));
        assert!(parse_recording("{}").is_err());
        assert!(parse_recording(r#"{"snapshot":{"cols":1}}"#).is_err());
    }
}
