//! R3（49）：SSH 命令守卫快照（`shell.ssh.guard` 的 `{guard:{enabled,custom,counts,rules}}`）。
//!
//! 30–45 的 R2 只把守卫返回压成一行 note；R3 的守卫二级弹层（旧 sheets.js:220-335）
//! 需要规则表格、使用计数、自定义增删的真实数据。数据只来自 Host `shell.ssh.guard` 的响应。

use crate::host_source::Json;
use crate::State;

#[derive(Clone, Debug, Default)]
pub struct GuardRule {
    pub id: String,
    pub class: String,
    pub title: String,
    pub usage: String,
}

#[derive(Clone, Debug, Default)]
pub struct GuardState {
    pub rules: Vec<GuardRule>,
    pub counts: std::collections::HashMap<String, u64>,
    pub custom: Vec<String>,
}

/// 把 `shell.ssh.guard` 的 `guard` 对象写进状态（`enabled` → s.blacklist）。
pub fn apply_snapshot(s: &mut State, guard: &Json) {
    let mut state = GuardState::default();
    if let Some(enabled) = guard.get("enabled") {
        for (i, key) in ["A", "B", "C", "custom"].iter().enumerate() {
            if let Some(v) = enabled.get(key).and_then(Json::as_bool) {
                s.blacklist[i] = v;
            }
        }
    }
    if let Some(custom) = guard.get("custom").and_then(Json::as_array) {
        state.custom = custom.iter().filter_map(Json::as_str).map(|s| s.to_string()).collect();
    }
    if let Some(counts) = guard.get("counts") {
        if let Json::Object(entries) = counts {
            for (key, value) in entries {
                if let Some(n) = value.as_f64() {
                    state.counts.insert(key.clone(), n.max(0.0) as u64);
                }
            }
        }
    }
    if let Some(rules) = guard.get("rules").and_then(Json::as_array) {
        state.rules = rules
            .iter()
            .filter_map(|r| {
                Some(GuardRule {
                    id: r.get("id")?.as_str()?.to_string(),
                    class: r.get("class").and_then(Json::as_str).unwrap_or("").to_string(),
                    title: r.get("title").and_then(Json::as_str).unwrap_or("").to_string(),
                    usage: r.get("usage").and_then(Json::as_str).unwrap_or("").to_string(),
                })
            })
            .collect();
    }
    s.guard = state;
}

pub fn count(s: &State, id: &str) -> u64 {
    s.guard.counts.get(id).copied().unwrap_or(0)
}

/// 自定义命令的计数键是 `custom:<command>`（旧 sheets.js:292）。
pub fn custom_count(s: &State, command: &str) -> u64 {
    s.guard.counts.get(&format!("custom:{command}")).copied().unwrap_or(0)
}

/// 某类的规则（旧 `guard.rules.filter(rule => rule.class === cls)`）。
pub fn rules_of<'a>(s: &'a State, class: &str) -> Vec<&'a GuardRule> {
    s.guard.rules.iter().filter(|r| r.class == class).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_source::parse_json;

    #[test]
    fn snapshot_projects_enabled_custom_counts_and_rules() {
        let json = parse_json(
            r#"{
                "enabled": {"A": true, "B": false, "C": true, "custom": true},
                "custom": ["ls", "rm -rf"],
                "counts": {"A": 3, "custom:ls": 2, "negative": -4},
                "rules": [
                    {"id": "r1", "class": "A", "title": "只读", "usage": "ls"},
                    {"id": "r2", "class": "B"},
                    {"id": "r3", "class": "A"},
                    {"title": "missing id"}
                ]
            }"#,
        )
        .unwrap();
        let mut s = State::default();
        apply_snapshot(&mut s, &json);
        assert_eq!(s.blacklist, [true, false, true, true]);
        assert_eq!(s.guard.custom, vec!["ls".to_string(), "rm -rf".to_string()]);
        assert_eq!(count(&s, "A"), 3);
        assert_eq!(count(&s, "negative"), 0);
        assert_eq!(count(&s, "missing"), 0);
        assert_eq!(custom_count(&s, "ls"), 2);
        assert_eq!(custom_count(&s, "rm -rf"), 0);
        assert_eq!(s.guard.rules.len(), 3);
        assert_eq!(rules_of(&s, "A").len(), 2);
        assert_eq!(rules_of(&s, "A")[0].title, "只读");
        assert_eq!(rules_of(&s, "A")[0].usage, "ls");
        assert_eq!(rules_of(&s, "B")[0].title, "");
        assert!(rules_of(&s, "missing").is_empty());
    }

    #[test]
    fn empty_or_malformed_snapshot_resets_previous_state() {
        let mut s = State::default();
        apply_snapshot(&mut s, &parse_json(r#"{"custom":["a"],"counts":{"A":9}}"#).unwrap());
        apply_snapshot(&mut s, &parse_json("{}").unwrap());
        assert_eq!(s.guard.custom.len(), 0);
        assert_eq!(count(&s, "A"), 0);
        assert!(s.guard.rules.is_empty());
    }
}
