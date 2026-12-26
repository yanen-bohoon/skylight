//! Host 运行时适配层（B1）：**唯一**决定“Host 进程怎么起来”的地方。
//!
//! 选型（2026-12-19 Owner/专家定案）：Windows 正式版**随包官方 Node.js LTS `node.exe`**，
//! 由 Rune 按安装位置解析绝对路径启动；Host、MCP、CLI 共用同一份运行时文件，沿用现有进程与
//! 会话边界。SEA 本期不引入。
//!
//! - 正式（release）构建：只认 `<安装目录>\runtime\node.exe` 与 `<安装目录>\app\main.mjs`，
//!   不查 PATH、不依赖工作目录、不回退开发机 Node；缺失立即报错（安装不完整）。
//! - 开发（debug）构建：为方便本机迭代，用系统 Node + 仓库 `app/main.mjs`；这条路径不会
//!   进入正式分发（`cfg!(debug_assertions)` 分流），打包验证必须用 release 产物。
//!
//! 运行时版本/校验/许可记录在 `deliverables/U-Rune替代前端-实施报告.md`；升级时整套
//! 运行时+依赖+Host+Rune 一起换，不混版。
//!
//! 边界：本模块不读 `SKYLIGHT_SOURCE` 之类的用户开关；正常入口永远走 Host。
//! `--instance` 只为测试/并行隔离追加，正常启动不出现。

use std::path::{Path, PathBuf};

/// 正式版随包的 Node LTS 版本（Windows x64）。升级这个常量必须同时换 `runtime/node.exe`、
/// 记录官方 SHA-256/签名并整套回归；不允许只改版本号。
pub(crate) const BUNDLED_NODE_VERSION: &str = "24.15.0";

/// 启动 Host 所需的全部进程参数（不含环境变量；环境由父进程继承）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HostRuntime {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
}

/// 解析运行时：release 只认随包运行时；debug 用开发期 Node。
pub(crate) fn resolve() -> Result<HostRuntime, String> {
    if cfg!(debug_assertions) {
        development_node_runtime()
    } else {
        bundled_node_runtime()
    }
}

/// 正式入口：安装目录 = 当前 exe 所在目录；运行时/入口都必须在那里，缺一即报错。
///
/// 布局（打包批次落地，本批先用同样布局做隔离发布目录验证）：
/// ```text
/// <install>\Skylight.exe 或 rune-skylight-prototype.exe
/// <install>\runtime\node.exe
/// <install>\app\main.mjs
/// <install>\host\...
/// <install>\node_modules\...
/// ```
fn bundled_node_runtime() -> Result<HostRuntime, String> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("无法解析当前可执行文件路径：{error}"))?;
    let install = exe
        .parent()
        .ok_or_else(|| format!("无法解析安装目录：{}", exe.display()))?;
    bundled_runtime_at(install, BUNDLED_NODE_VERSION)
}

fn bundled_runtime_at(install: &Path, expected_version: &str) -> Result<HostRuntime, String> {
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let runtime = install.join("runtime").join(node_name);
    if !runtime.is_file() {
        return Err(format!(
            "随包 Node 运行时缺失：{}（正式版要求 Node.js LTS {expected_version}，不依赖 PATH/开发机 Node，安装不完整）",
            runtime.display()
        ));
    }
    let entry = install.join("app").join("main.mjs");
    if !entry.is_file() {
        return Err(format!(
            "Host 入口缺失：{}（安装不完整）",
            entry.display()
        ));
    }
    Ok(HostRuntime {
        program: runtime,
        args: vec![path_text(&entry), "--shell=never".to_string()],
        cwd: install.to_path_buf(),
    })
}

fn development_node_runtime() -> Result<HostRuntime, String> {
    let repo = repo_root()?;
    let entry = repo.join("app").join("main.mjs");
    if !entry.is_file() {
        return Err(format!(
            "Host 入口不存在：{}（开发期适配层要求仓库 app/main.mjs）",
            entry.display()
        ));
    }
    let program = find_node()?;
    Ok(HostRuntime {
        program,
        args: vec![path_text(&entry), "--shell=never".to_string()],
        cwd: repo,
    })
}

/// 测试/并行隔离：追加 `--instance=NAME`。空串 = 生产行为（调用方负责校验名字）。
pub(crate) fn with_instance(mut runtime: HostRuntime, instance: &str) -> HostRuntime {
    if !instance.is_empty() {
        runtime.args.push(format!("--instance={instance}"));
    }
    runtime
}

fn repo_root() -> Result<PathBuf, String> {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let root = manifest.join("..").join("..").join("..");
    root.canonicalize()
        .map_err(|error| format!("无法解析仓库根 {}：{error}", root.display()))
}

fn find_node() -> Result<PathBuf, String> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    #[cfg(windows)]
    {
        // 标准安装位置兜底：PATH 被裁剪时（服务/计划任务）仍能找到 Node。
        for base in ["C:\\Program Files\\nodejs", "C:\\Program Files (x86)\\nodejs"] {
            let candidate = Path::new(base).join(name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(format!(
        "找不到 Node 可执行文件（{name}）：开发期 Host 运行时需要系统 Node"
    ))
}

fn path_text(path: &Path) -> String {
    let text = path.to_string_lossy();
    // `canonicalize()` 在 Windows 返回 `\\?\C:\...`；Node 的模块解析不接受 verbatim 前缀
    // （实测 `lstat 'C:'`）。开发期适配层交出去的路径去前缀，UNC 形式也还原成 `\\server\share`。
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn development_runtime_points_at_repo_host_entry() {
        let runtime = development_node_runtime().expect("development runtime");
        assert!(runtime.program.is_file(), "node 不存在：{}", runtime.program.display());
        assert_eq!(runtime.args.len(), 2, "开发期只允许入口 + --shell=never");
        assert!(runtime.args[0].replace('\\', "/").ends_with("app/main.mjs"));
        assert_eq!(runtime.args[1], "--shell=never");
        assert!(runtime.cwd.join("app").join("main.mjs").is_file());
    }

    #[test]
    fn instance_is_opt_in_and_exact() {
        let runtime = development_node_runtime().expect("development runtime");
        let production = with_instance(runtime.clone(), "");
        assert_eq!(production.args, runtime.args, "空实例必须与生产逐字一致");
        let isolated = with_instance(runtime.clone(), "b1");
        assert_eq!(
            isolated.args.last().map(String::as_str),
            Some("--instance=b1")
        );
        assert_eq!(isolated.args.len(), runtime.args.len() + 1);
    }

    #[test]
    fn bundled_layout_is_absolute_and_fails_closed() {
        let install = std::env::temp_dir().join(format!("rune-b1-install-{}", std::process::id()));
        let runtime_dir = install.join("runtime");
        let app_dir = install.join("app");
        std::fs::create_dir_all(&runtime_dir).expect("runtime dir");
        std::fs::create_dir_all(&app_dir).expect("app dir");
        // 缺失时必须在启动前明确报错，且错误里带期望路径。
        let missing = bundled_runtime_at(&install, BUNDLED_NODE_VERSION).expect_err("missing node must fail");
        assert!(missing.contains("随包 Node 运行时缺失"), "{missing}");

        let node = runtime_dir.join(if cfg!(windows) { "node.exe" } else { "node" });
        std::fs::write(&node, b"stub").expect("node stub");
        let missing_entry = bundled_runtime_at(&install, BUNDLED_NODE_VERSION).expect_err("missing entry must fail");
        assert!(missing_entry.contains("Host 入口缺失"), "{missing_entry}");

        std::fs::write(app_dir.join("main.mjs"), b"// stub").expect("entry stub");
        let runtime = bundled_runtime_at(&install, BUNDLED_NODE_VERSION).expect("bundled runtime");
        assert!(runtime.program.is_absolute(), "运行时必须是绝对路径");
        assert_eq!(runtime.program, node);
        assert!(runtime.args[0].ends_with("main.mjs"));
        assert!(!runtime.args.iter().any(|arg| arg == "node.exe"), "不得依赖 PATH 解析");
        assert_eq!(runtime.cwd, install);
        let _ = std::fs::remove_dir_all(&install);
    }
}
