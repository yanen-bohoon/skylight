//! 项目文案与「创建项目」对话框的纯逻辑（树/下拉/历史统一显示名 + 本地校验）。
//!
//! 与 Host `project-registry.js` 保持口径：`uncategorized` 是保留键，永不直接显示；
//! 空键与 `uncategorized` 统一显示「未分组」，只有清空清理文案保留「未分类」。
//! 显示名与项目键解耦：注册项目用注册名，旧会话/SSH 键回落到原键名。

use rune::TextEdit;

use crate::host_source::{self, ProjectInfo};

/// 旧 `i18n.js:treeUncategorized`：树组头 / 归档分组 / 新建会话项目选项统一文案。
pub(crate) const UNGROUPED_LABEL: &str = "未分组";
pub(crate) const UNCATEGORIZED_KEY: &str = "uncategorized";

/// 名称 trim 后 1–40 个 Unicode 码点，禁止控制字符（与 Host `normalizeProjectName` 一致）。
pub(crate) const MAX_NAME_CHARS: usize = 40;
pub(crate) const MAX_FOLDERS: usize = 32;

fn is_control_char(ch: char) -> bool {
    let code = ch as u32;
    code <= 0x1f || (0x7f..=0x9f).contains(&code)
}

/// 名称校验：返回规范化后的名称或可读错误（Host 还会再次校验）。
pub(crate) fn normalize_project_name(raw: &str) -> Result<String, &'static str> {
    if raw.chars().any(is_control_char) {
        return Err("项目名称不能包含控制字符");
    }
    let trimmed = raw.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.is_empty() {
        return Err("请填写项目名称");
    }
    if chars.len() > MAX_NAME_CHARS {
        return Err("项目名称最多 40 个字符");
    }
    Ok(trimmed.to_string())
}

/// 会话/历史里的项目键 → 树组内部键（空与 `uncategorized` 归一）。
pub(crate) fn project_group_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(UNCATEGORIZED_KEY) {
        UNCATEGORIZED_KEY.to_string()
    } else {
        trimmed.to_string()
    }
}

/// 项目键 → 界面显示名（注册项目优先用名称，未分组显示「未分组」，未知键回落到键名）。
pub(crate) fn project_display_name(key: &str, registered: &[ProjectInfo]) -> String {
    let canonical = project_group_key(key);
    if canonical == UNCATEGORIZED_KEY {
        return UNGROUPED_LABEL.to_string();
    }
    registered
        .iter()
        .find(|project| project.key == canonical)
        .map(|project| project.name.clone())
        .unwrap_or(canonical)
}

/// 新建会话/SSH 项目下拉的显示名（空值 = 「不分组（默认）」）。
pub(crate) fn project_choice_label(key: &str, registered: &[ProjectInfo]) -> String {
    if key.trim().is_empty() {
        "不分组（默认）".to_string()
    } else {
        project_display_name(key, registered)
    }
}

/// D9：新会话/SSH 草稿必须提交真实项目键；空/空白/uncategorized 给出与 Host 同口径的提示。
pub(crate) fn project_key_problem(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        Some("projectKey must be explicitly provided")
    } else if trimmed.eq_ignore_ascii_case(UNCATEGORIZED_KEY) {
        Some("projectKey uncategorized is only a one-time migration source")
    } else {
        None
    }
}

/// 可用于新会话/SSH 请求的真实项目键；空/uncategorized 返回 None，绝不发给 Host。
pub(crate) fn selectable_project_key(raw: &str) -> Option<String> {
    project_key_problem(raw).is_none().then(|| raw.trim().to_string())
}

/// 源文件夹的绝对路径词法校验（Windows 盘符 / UNC / POSIX；与 Host 同口径）。
pub(crate) fn validate_folder(raw: &str) -> Result<String, &'static str> {
    let text = raw.trim();
    if text.is_empty() || text.len() > 4096 || text.chars().any(is_control_char) {
        return Err("源文件夹必须是绝对路径");
    }
    let bytes = text.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    let unc = text.starts_with("\\\\") || text.starts_with("//");
    if !drive && !unc && !text.starts_with('/') {
        return Err("源文件夹必须是绝对路径");
    }
    let normalized = normalize_absolute_folder(text);
    if normalized.is_empty() {
        return Err("源文件夹必须是绝对路径");
    }
    Ok(normalized)
}

/// 仅做词法规范化（`.`/`..`、分隔符、末尾斜杠）；大小写比较留给 `folder_identity`。
fn normalize_absolute_folder(text: &str) -> String {
    let windows = (text.len() >= 3
        && text.as_bytes()[0].is_ascii_alphabetic()
        && text.as_bytes()[1] == b':'
        && (text.as_bytes()[2] == b'\\' || text.as_bytes()[2] == b'/'))
        || text.starts_with("\\\\")
        || text.starts_with("//");
    let sep = if windows { '\\' } else { '/' };
    let (root, rest): (String, &str) = if windows && text.as_bytes()[0].is_ascii_alphabetic() {
        let drive = text[..1].to_ascii_uppercase();
        (format!("{drive}:"), &text[3..])
    } else if windows {
        let normalized = text.replace('/', "\\");
        let body = normalized.trim_start_matches('\\');
        let mut parts = body.split('\\').filter(|part| !part.is_empty());
        let server = parts.next().unwrap_or("");
        let share = parts.next().unwrap_or("");
        if server.is_empty() || share.is_empty() {
            return String::new();
        }
        let tail = normalize_segments(parts);
        let root = format!("\\\\{server}\\{share}");
        return if tail.is_empty() { root } else { format!("{root}\\{}", tail.join("\\")) };
    } else {
        ("/".to_string(), text.trim_start_matches('/'))
    };
    let segments = rest.split(['\\', '/']);
    let parts = normalize_segments(segments);
    let prefix = if root.ends_with(sep) { root } else { format!("{root}{sep}") };
    if parts.is_empty() {
        prefix
    } else {
        format!("{prefix}{}", parts.join(&sep.to_string()))
    }
}

fn normalize_segments<'a>(segments: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut stack: Vec<&'a str> = Vec::new();
    for segment in segments {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            stack.pop();
            continue;
        }
        stack.push(segment);
    }
    stack
}

/// 去末尾斜杠 + Windows 不区分大小写，用于本地重复文件夹判定。
fn folder_identity(normalized: &str) -> String {
    let lower = normalized.trim_end_matches(['\\', '/']).to_ascii_lowercase();
    if lower.len() == 2 && lower.as_bytes()[1] == b':' {
        format!("{lower}\\")
    } else {
        lower
    }
}

/// 创建项目对话框状态。
#[derive(Clone, Debug)]
pub(crate) struct ProjectDialog {
    pub(crate) open: bool,
    pub(crate) name: TextEdit,
    pub(crate) folders: Vec<String>,
    pub(crate) error: Option<String>,
    pub(crate) submitting: bool,
    /// 本轮创建请求号：旧请求回执不覆盖当前对话框错误。
    pub(crate) last_request: u64,
}

impl Default for ProjectDialog {
    fn default() -> Self {
        Self {
            open: false,
            name: TextEdit::new(""),
            folders: Vec::new(),
            error: None,
            submitting: false,
            last_request: 0,
        }
    }
}

impl ProjectDialog {
    pub(crate) fn open_new(&mut self) {
        self.open = true;
        self.name = TextEdit::new("");
        self.folders.clear();
        self.error = None;
        self.submitting = false;
        self.last_request = 0;
    }

    pub(crate) fn close(&mut self) {
        self.open = false;
        self.error = None;
        self.submitting = false;
    }

    /// 合并本机文件对话框返回的多个目录，去重并实时校验；错误就地显示，不丢已选项。
    pub(crate) fn add_folders(&mut self, picked: &[String]) {
        let mut existing = std::collections::HashSet::new();
        for folder in &self.folders {
            existing.insert(folder_identity(folder));
        }
        let mut error = None;
        for raw in picked {
            match validate_folder(raw) {
                Ok(folder) => {
                    if self.folders.len() >= MAX_FOLDERS {
                        error = Some(format!("源文件夹最多 {MAX_FOLDERS} 个"));
                        break;
                    }
                    let identity = folder_identity(&folder);
                    if existing.contains(&identity) {
                        error = Some(format!("源文件夹重复：{folder}"));
                        continue;
                    }
                    existing.insert(identity);
                    self.folders.push(folder);
                }
                Err(message) => error = Some(message.to_string()),
            }
        }
        self.error = error;
    }

    pub(crate) fn remove_folder(&mut self, index: usize) {
        if index < self.folders.len() {
            self.folders.remove(index);
            self.error = None;
        }
    }

    /// 提交前本地校验，返回发往 Host 的 `{name, folders}`。
    pub(crate) fn validate(&self, registered: &[ProjectInfo]) -> Result<(String, Vec<String>), String> {
        let name = normalize_project_name(&self.name.text).map_err(str::to_string)?;
        if self.folders.is_empty() {
            return Err("至少添加一个源文件夹".to_string());
        }
        let name_key = name.to_lowercase();
        for project in registered {
            if project.name.trim().to_lowercase() == name_key || project.key.to_lowercase() == name_key {
                return Err(format!("项目名称已存在：{}", project.name));
            }
        }
        let mut seen = std::collections::HashSet::new();
        for project in registered {
            for folder in &project.folders {
                if let Ok(normalized) = validate_folder(folder) {
                    seen.insert(folder_identity(&normalized));
                }
            }
        }
        for folder in &self.folders {
            let normalized = validate_folder(folder).map_err(str::to_string)?;
            let identity = folder_identity(&normalized);
            if !seen.insert(identity.clone()) {
                return Err(format!("源文件夹已属于其他项目：{folder}"));
            }
        }
        Ok((name, self.folders.clone()))
    }
}

/// 构造 `projects.create` 参数 JSON（与 `host_source::project_create_params` 同口径）。
pub(crate) fn project_create_params(name: &str, folders: &[String]) -> String {
    let folders = folders
        .iter()
        .map(|folder| format!("\"{}\"", host_source::json_escape(folder)))
        .collect::<Vec<_>>()
        .join(",");
    format!("{{\"name\":\"{}\",\"folders\":[{}]}}", host_source::json_escape(name), folders)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(key: &str, name: &str, folders: &[&str]) -> ProjectInfo {
        ProjectInfo {
            key: key.to_string(),
            name: name.to_string(),
            folders: folders.iter().map(|folder| folder.to_string()).collect(),
            legacy: false,
        }
    }

    #[test]
    fn ungrouped_labels_never_expose_raw_key() {
        let registered = vec![project("embedded-a", "嵌入式 A", &[])];
        assert_eq!(project_group_key(""), UNCATEGORIZED_KEY);
        assert_eq!(project_group_key("uncategorized"), UNCATEGORIZED_KEY);
        assert_eq!(project_group_key("UNCATEGORIZED"), UNCATEGORIZED_KEY);
        assert_eq!(project_display_name("", &registered), "未分组");
        assert_eq!(project_display_name("uncategorized", &registered), "未分组");
        assert_eq!(project_display_name("embedded-a", &registered), "嵌入式 A");
        assert_eq!(project_display_name("legacy-key", &registered), "legacy-key");
        assert_eq!(project_choice_label("", &registered), "不分组（默认）");
        assert_eq!(project_choice_label("embedded-a", &registered), "嵌入式 A");
        assert_eq!(project_choice_label("uncategorized", &registered), "未分组");
    }

    #[test]
    fn selectable_project_key_rejects_empty_and_uncategorized() {
        assert_eq!(selectable_project_key(" embedded-a "), Some("embedded-a".into()));
        assert_eq!(selectable_project_key(""), None);
        assert_eq!(selectable_project_key("   "), None);
        assert_eq!(selectable_project_key("uncategorized"), None);
        assert_eq!(selectable_project_key(" UNCATEGORIZED "), None);
        assert_eq!(
            project_key_problem(""),
            Some("projectKey must be explicitly provided")
        );
        assert_eq!(
            project_key_problem("uncategorized"),
            Some("projectKey uncategorized is only a one-time migration source")
        );
    }

    #[test]
    fn name_validation_matches_host_rules() {
        assert_eq!(normalize_project_name("  嵌入式 A  "), Ok("嵌入式 A".to_string()));
        assert_eq!(normalize_project_name(""), Err("请填写项目名称"));
        assert_eq!(normalize_project_name("   "), Err("请填写项目名称"));
        assert_eq!(normalize_project_name("A\u{0007}"), Err("项目名称不能包含控制字符"));
        assert_eq!(normalize_project_name(&"x".repeat(41)), Err("项目名称最多 40 个字符"));
        assert_eq!(normalize_project_name(&"x".repeat(40)).map(|name| name.chars().count()), Ok(40));
    }

    #[test]
    fn folder_validation_and_duplicates() {
        assert_eq!(validate_folder("c:/work//embA/../embA/").unwrap(), "C:\\work\\embA");
        assert_eq!(validate_folder("\\\\server\\share\\Dir\\").unwrap(), "\\\\server\\share\\Dir");
        assert_eq!(validate_folder("/srv/work/").unwrap(), "/srv/work");
        assert!(validate_folder("relative/path").is_err());
        assert!(validate_folder("C:\\work\u{0000}\\a").is_err());
        let mut dialog = ProjectDialog::default();
        dialog.open_new();
        dialog.add_folders(&["c:/work/emba".into(), "C:\\Work\\EmbA\\".into(), "C:\\Work\\B".into()]);
        assert_eq!(dialog.folders, vec!["C:\\work\\emba", "C:\\Work\\B"]);
        assert!(dialog.error.as_deref().is_some_and(|error| error.contains("重复")));
        dialog.remove_folder(0);
        assert_eq!(dialog.folders, vec!["C:\\Work\\B"]);
        assert_eq!(dialog.error, None);
    }

    #[test]
    fn dialog_validate_rejects_duplicate_name_and_folder() {
        let registered = vec![
            project("embedded-a", "嵌入式 A", &["C:\\Work\\EmbA"]),
            project("legacy", "legacy", &[]),
        ];
        let mut dialog = ProjectDialog::default();
        dialog.open_new();
        assert_eq!(dialog.validate(&registered), Err("请填写项目名称".to_string()));
        dialog.name = TextEdit::new("新项目");
        assert_eq!(dialog.validate(&registered), Err("至少添加一个源文件夹".to_string()));
        dialog.add_folders(&["c:\\work\\emba\\".into()]);
        assert!(dialog.validate(&registered).unwrap_err().contains("已属于其他项目"));
        dialog.folders.clear();
        dialog.add_folders(&["C:\\Work\\New".into()]);
        assert_eq!(
            dialog.validate(&registered),
            Ok(("新项目".to_string(), vec!["C:\\Work\\New".to_string()]))
        );
        dialog.name = TextEdit::new("嵌入式 A");
        assert!(dialog.validate(&registered).unwrap_err().contains("项目名称已存在"));
        dialog.name = TextEdit::new("legacy");
        assert!(dialog.validate(&registered).unwrap_err().contains("项目名称已存在"));
        dialog.close();
        assert!(!dialog.open);
        assert_eq!(dialog.error, None);
    }

    #[test]
    fn create_params_escapes_quotes_and_backslashes() {
        assert_eq!(
            project_create_params("项目 \"A\"", &["C:\\Work\\A".to_string()]),
            r#"{"name":"项目 \"A\"","folders":["C:\\Work\\A"]}"#
        );
    }
}
