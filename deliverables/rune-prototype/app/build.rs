//! R5 后续：把仓库根 `build/icon.ico` 作为 Win32 资源嵌进可执行文件（RT_GROUP_ICON / RT_ICON）。
//!
//! 旧版只调用 `rune::set_app_icon` 设置运行期窗口/任务栏图标；PE 资源里没有图标，Explorer
//! 的任务栏/Alt+Tab 与快捷方式回退图标仍是默认图标。这里用 Windows SDK 的 `rc.exe` 把
//! `icon.ico` 编成 `.res` 再交给 MSVC 链接器，避免引入额外 crate。

use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let manifest = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is set by cargo"),
    );
    let icon = manifest.join("../../../build/icon.ico");
    let icon = icon.canonicalize().unwrap_or(icon);
    println!("cargo:rerun-if-changed={}", icon.display());
    if !icon.is_file() {
        panic!(
            "R5 icon resource: {} 不存在（需要仓库根 build/icon.ico）",
            icon.display()
        );
    }
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR is set by cargo"));
    let rc_path = out.join("skylight_icon.rc");
    let res_path = out.join("skylight_icon.res");
    let escaped = icon
        .display()
        .to_string()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    std::fs::write(&rc_path, format!("1 ICON \"{escaped}\"\n")).expect("write skylight_icon.rc");

    let rc = find_rc().expect(
        "R5 icon resource: 找不到 Windows SDK 的 rc.exe（可设置环境变量 RC 指向 rc.exe）",
    );
    let status = Command::new(&rc)
        .arg("/nologo")
        .arg("/fo")
        .arg(&res_path)
        .arg(&rc_path)
        .status()
        .unwrap_or_else(|error| panic!("运行 {} 失败：{error}", rc.display()));
    if !status.success() {
        panic!(
            "R5 icon resource: {} 编译 {} 失败（{status}）",
            rc.display(),
            icon.display()
        );
    }
    println!("cargo:rustc-link-arg-bins={}", res_path.display());
}

/// 找 Windows SDK 的 rc.exe：`RC` 环境变量优先，其次 `Windows Kits\10\bin\<版本>\<arch>` 取最新。
fn find_rc() -> Option<PathBuf> {
    if let Some(configured) = std::env::var_os("RC") {
        let path = PathBuf::from(configured);
        if path.is_file() {
            return Some(path);
        }
    }
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86") => "x86",
        _ => "x64",
    };
    let mut roots: Vec<PathBuf> = Vec::new();
    for key in ["ProgramFiles(x86)", "ProgramFiles", "WindowsSdkDir"] {
        if let Some(value) = std::env::var_os(key) {
            let base = PathBuf::from(value);
            roots.push(base.join("Windows Kits").join("10").join("bin"));
            roots.push(base.join("bin"));
        }
    }
    for root in roots {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        let mut versions: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        versions.sort();
        for version in versions.into_iter().rev() {
            let candidate = version.join(arch).join("rc.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}
