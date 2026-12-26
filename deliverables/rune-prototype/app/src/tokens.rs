//! 明窗 0.4.0 的设计令牌（深/浅两套）。
//!
//! 值来自 `shell/window.html`、`shell/tokens.mjs` 与 `client-src/lib/panel-css.js` 的实测，见 02 号文档 §4。
//! Rune 的 `Color::srgb` 按 sRGB 写入，Windows 上窗口默认按 sRGB 合成，截图可直接比对。
//! 注意两套语义色：
//!   - shell 壳（顶栏/侧栏/设备摘要等）用 `shell_*`（如 --sh-success-ink 深 #4ED17E / 浅 #166534）；
//!   - 面板（日志/会话页）用 `success_ink` 等 `--dsl-*` 派生色（深 #67D690 / 浅 #1C6232 = 68% 状态色
//!     与 32% 一级文字混色）。

use rune::Color;

#[derive(Clone, Copy)]
#[allow(dead_code)] // 令牌表保持完整（浅色/后续界面会用到的语义色）
pub struct Tokens {
    pub dark: bool,
    pub bg0: Color,
    pub bg1: Color,
    pub bg2: Color,
    pub bg3: Color,
    pub bg4: Color,
    pub sidebar: Color,
    pub text1: Color,
    pub text2: Color,
    pub text3: Color,
    pub accent: Color,
    pub accent_hover: Color,
    pub accent_soft: Color,
    pub accent_ink: Color,
    pub success: Color,
    /// 面板 `--dsl-success-ink`（68% 状态色 + 32% 一级文字）。
    pub success_ink: Color,
    /// 壳 `--sh-success-ink`（状态徽标文字）。
    pub shell_success_ink: Color,
    pub success_soft: Color,
    pub warn: Color,
    pub warn_ink: Color,
    pub warn_soft: Color,
    pub danger: Color,
    pub danger_ink: Color,
    pub danger_soft: Color,
    pub human: Color,
    pub human_soft: Color,
    pub agent: Color,
    pub agent_soft: Color,
    pub border1: Color,
    pub border2: Color,
    pub border3: Color,
    pub border4: Color,
    pub hover: Color,
    pub focus: Color,
    pub scrim: Color,
    pub card: Color,
}

pub fn dark() -> Tokens {
    Tokens {
        dark: true,
        bg0: Color::srgb(0x151517),
        bg1: Color::srgb(0x232324),
        bg2: Color::srgb(0x2C2C2E),
        bg3: Color::srgb(0x353638),
        bg4: Color::srgb(0x43454A),
        sidebar: Color::srgb(0x1B1B1C),
        text1: Color::srgb(0xF9FAFB),
        text2: Color::srgb(0xCFD3D6),
        text3: Color::srgb(0xADB2B8),
        accent: Color::srgb(0x7AAAFF),
        accent_hover: Color::srgb(0x5686FE),
        accent_soft: Color::srgba(0x7AAAFF24),
        accent_ink: Color::srgb(0xA3C4FE),
        success: Color::srgb(0x22C55E),
        success_ink: Color::srgb(0x67D690),
        shell_success_ink: Color::srgb(0x4ED17E),
        success_soft: Color::srgba(0x22C55E24),
        warn: Color::srgb(0xF59E0B),
        warn_ink: Color::srgb(0xF7AD31),
        warn_soft: Color::srgba(0xF59E0B24),
        danger: Color::srgb(0xF25A5A),
        danger_ink: Color::srgb(0xF25A5A),
        danger_soft: Color::srgba(0xF25A5A1A),
        human: Color::srgb(0xF7AD31),
        human_soft: Color::srgba(0xF7AD3124),
        agent: Color::srgb(0xA78BFA),
        agent_soft: Color::srgba(0xA78BFA24),
        border1: Color::srgba(0xFFFFFF0F),
        border2: Color::srgba(0xFFFFFF1F),
        border3: Color::srgba(0xFFFFFF29),
        border4: Color::srgba(0xFFFFFF33),
        hover: Color::srgba(0xFFFFFF14),
        focus: Color::srgba(0x7AAAFF8C),
        scrim: Color::srgba(0x00000080),
        card: Color::srgb(0x2C2C2E),
    }
}

pub fn light() -> Tokens {
    Tokens {
        dark: false,
        bg0: Color::srgb(0xFFFFFF),
        bg1: Color::srgb(0xFFFFFF),
        bg2: Color::srgb(0xF7F8FA),
        bg3: Color::srgb(0xF2F4F7),
        bg4: Color::srgb(0xE9EDF2),
        sidebar: Color::srgb(0xFFFFFF),
        text1: Color::srgb(0x1F2328),
        text2: Color::srgb(0x4A5563),
        text3: Color::srgb(0x667085),
        accent: Color::srgb(0x2563EB),
        accent_hover: Color::srgb(0x1D4ED8),
        accent_soft: Color::srgba(0x2563EB1A),
        accent_ink: Color::srgb(0x234FAD),
        success: Color::srgb(0x1A7F37),
        success_ink: Color::srgb(0x1C6232),
        shell_success_ink: Color::srgb(0x166534),
        success_soft: Color::srgba(0x1A7F371A),
        warn: Color::srgb(0x9A6700),
        warn_ink: Color::srgb(0x7A4D00),
        warn_soft: Color::srgba(0x9A67001A),
        danger: Color::srgb(0xCF222E),
        danger_ink: Color::srgb(0xA40E26),
        danger_soft: Color::srgba(0xCF222E1A),
        human: Color::srgb(0xB45309),
        human_soft: Color::srgba(0xB453091F),
        agent: Color::srgb(0x6D28D9),
        agent_soft: Color::srgba(0x6D28D91A),
        border1: Color::srgba(0x0F172A0A),
        border2: Color::srgba(0x0F172A1A),
        border3: Color::srgba(0x0F172A1F),
        border4: Color::srgba(0x0F172A29),
        hover: Color::srgba(0x0F172A0F),
        focus: Color::srgba(0x2563EB8C),
        scrim: Color::srgba(0x00000052),
        card: Color::srgb(0xF7F8FA),
    }
}

// 字阶：字号 / 字重 / 行高。与参考 CSS 的 token 一致（壳 14/20，弹层 12/18 与 13/20，日志 12/18）。
// 字体栈与 shell/window.html、panel-css.js 相同：本机命中 Microsoft YaHei（UI）与 Consolas（mono）。
pub const UI_10_STRONG: rune::TextStyle = rune::TextStyle::new(10.0, 600.0).lh(16.0);
/// R3 58：旧 panel-css.js:1996,2003 的 10.5px 小字（补梯）。
pub const UI_10_5: rune::TextStyle = rune::TextStyle::new(10.5, 400.0).lh(14.0);
pub const UI_11: rune::TextStyle = rune::TextStyle::new(11.0, 500.0).lh(14.0);
pub const UI_11_TIGHT: rune::TextStyle = rune::TextStyle::new(11.0, 500.0).lh(11.0);
pub const UI_12: rune::TextStyle = rune::TextStyle::new(12.0, 400.0).lh(18.0);
/// R5 §3/§4：旧 `.dsl-input/.dsl-select` 的 `font-variant-numeric: tabular-nums`（12px 输入/下拉）。
pub const UI_12_TNUM: rune::TextStyle =
    rune::TextStyle::new(12.0, 400.0).lh(18.0).features("'tnum' 1");
pub const UI_12_LH20: rune::TextStyle = rune::TextStyle::new(12.0, 400.0).lh(20.0);
pub const UI_12_MED: rune::TextStyle = rune::TextStyle::new(12.0, 500.0).lh(18.0);
pub const UI_12_STRONG: rune::TextStyle = rune::TextStyle::new(12.0, 600.0).lh(18.0);
pub const UI_13: rune::TextStyle = rune::TextStyle::new(13.0, 400.0).lh(20.0);
pub const UI_13_MED: rune::TextStyle = rune::TextStyle::new(13.0, 500.0).lh(20.0);
pub const UI_14: rune::TextStyle = rune::TextStyle::new(14.0, 400.0).lh(20.0);
pub const UI_14_LH22: rune::TextStyle = rune::TextStyle::new(14.0, 400.0).lh(22.0);
pub const UI_14_MED: rune::TextStyle = rune::TextStyle::new(14.0, 500.0).lh(20.0);
pub const UI_14_MED22: rune::TextStyle = rune::TextStyle::new(14.0, 500.0).lh(22.0);
pub const UI_16_MED: rune::TextStyle = rune::TextStyle::new(16.0, 500.0).lh(24.0);
/// R3 58：旧 shell/tokens.mjs:88-100 的 18/24 阶梯（品牌 600 18/24；品牌已矢量）。
pub const UI_18_24: rune::TextStyle = rune::TextStyle::new(18.0, 400.0).lh(24.0);
pub const UI_18_24_STRONG: rune::TextStyle = rune::TextStyle::new(18.0, 600.0).lh(24.0);
pub const MONO_11: rune::TextStyle = rune::TextStyle::new(11.0, 400.0).lh(16.0).mono();
/// R3 58：旧 panel-css.js:2046 的 11.5px/1.45 mono。
pub const MONO_11_5: rune::TextStyle = rune::TextStyle::new(11.5, 400.0).lh(16.7).mono();
pub const MONO_12: rune::TextStyle = rune::TextStyle::new(12.0, 400.0).lh(18.0).mono();
pub const MONO_12_MED: rune::TextStyle = rune::TextStyle::new(12.0, 500.0).lh(18.0).mono();
/// R2 27/29：旧 panel-css.js:1008-1010 的 12px/1.65 行高（19.8）与 29 的 12px/19px 提示条。
pub const MONO_12_LOG: rune::TextStyle = rune::TextStyle::new(12.0, 400.0).lh(19.8).mono();
pub const MONO_12_LH19: rune::TextStyle = rune::TextStyle::new(12.0, 400.0).lh(19.0).mono();
pub const MONO_12_STRONG: rune::TextStyle = rune::TextStyle::new(12.0, 600.0).lh(12.0).mono();
pub const MONO_12_STRONG18: rune::TextStyle = rune::TextStyle::new(12.0, 600.0).lh(18.0).mono();
/// R2 35：SSH 终端 xterm 13px 字号。
pub const MONO_13: rune::TextStyle = rune::TextStyle::new(13.0, 400.0).lh(18.0).mono();
pub const MONO_13_MED: rune::TextStyle = rune::TextStyle::new(13.0, 500.0).lh(18.0).mono();

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dark_and_light_palettes_keep_distinct_shell_and_panel_ink() {
        let dark = dark();
        let light = light();
        assert!(dark.dark);
        assert!(!light.dark);
        assert_eq!(dark.bg0, Color::srgb(0x151517));
        assert_eq!(light.bg0, Color::srgb(0xFFFFFF));
        assert_ne!(dark.accent, light.accent);
        assert_ne!(dark.success_ink, dark.shell_success_ink);
        assert_ne!(dark.warn, dark.warn_ink);
        assert_ne!(light.danger, light.danger_ink);
        assert_eq!(dark.success_ink, Color::srgb(0x67D690));
        assert_eq!(light.shell_success_ink, Color::srgb(0x166534));
        assert!(dark.scrim.a < 1.0 && light.scrim.a < 1.0);
    }
}
