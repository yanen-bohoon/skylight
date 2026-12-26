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
