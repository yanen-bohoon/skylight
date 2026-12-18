//! 明窗 0.4.0 的设计令牌（深色一套；浅色沿用同一结构，后续阶段补）。
//!
//! 值来自 `shell/tokens.mjs` 与 `client-src/lib/panel-css.js` 的实测，见 02 号文档 §4。
//! Rune 的 `Color::srgb` 按 sRGB 写入，Windows 上窗口默认按 sRGB 合成，截图可直接比对。

use rune::Color;

#[derive(Clone, Copy)]
pub struct Tokens {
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
    pub success: Color,
    pub success_ink: Color,
    pub success_soft: Color,
    pub warn: Color,
    pub warn_ink: Color,
    pub warn_soft: Color,
    pub danger: Color,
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
        success: Color::srgb(0x22C55E),
        // color-mix(in srgb, success 68%, label-primary)：约 #67D690。
        success_ink: Color::srgb(0x67D690),
        success_soft: Color::srgba(0x22C55E24),
        warn: Color::srgb(0xF59E0B),
        warn_ink: Color::srgb(0xF7AD31),
        warn_soft: Color::srgba(0xF59E0B24),
        danger: Color::srgb(0xF25A5A),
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

// 字阶：字号 / 字重 / 行高。UI 用 Microsoft YaHei（参考图的实际命中），
// 等宽用 Consolas（参考栈里 Cascadia/JetBrains 本机不存在）。
pub const UI_11: rune::TextStyle = rune::TextStyle::new(11.0, 500.0).lh(14.0);
pub const UI_12: rune::TextStyle = rune::TextStyle::new(12.0, 400.0).lh(18.0);
pub const UI_12_MED: rune::TextStyle = rune::TextStyle::new(12.0, 500.0).lh(18.0);
pub const UI_12_STRONG: rune::TextStyle = rune::TextStyle::new(12.0, 600.0).lh(18.0);
pub const UI_13: rune::TextStyle = rune::TextStyle::new(13.0, 400.0).lh(20.0);
pub const UI_13_MED: rune::TextStyle = rune::TextStyle::new(13.0, 500.0).lh(20.0);
pub const UI_14: rune::TextStyle = rune::TextStyle::new(14.0, 400.0).lh(20.0);
pub const UI_14_MED: rune::TextStyle = rune::TextStyle::new(14.0, 500.0).lh(20.0);
pub const UI_18: rune::TextStyle = rune::TextStyle::new(18.0, 600.0).lh(24.0);
pub const BRAND_BADGE: rune::TextStyle = rune::TextStyle::new(11.0, 700.0).lh(14.0).tracking(0.9);
pub const MONO_11: rune::TextStyle = rune::TextStyle::new(11.0, 400.0).lh(16.0).mono();
pub const MONO_12: rune::TextStyle = rune::TextStyle::new(12.0, 400.0).lh(18.0).mono();
pub const MONO_12_MED: rune::TextStyle = rune::TextStyle::new(12.0, 500.0).lh(18.0).mono();
pub const MONO_12_STRONG: rune::TextStyle = rune::TextStyle::new(12.0, 600.0).lh(18.0).mono();
