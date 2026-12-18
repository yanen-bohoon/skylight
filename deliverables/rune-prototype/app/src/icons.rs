//! 明窗图标：把 `client-src/ui/glyphs.js` 的 24×24 描边路径搬到 Rune 的 `Shape`。
//! 不依赖图标字体，任何 DPI 下都是矢量。

use rune::{Color, El, LineCap, Shape, canvas, el};

pub const TOGGLE: &str = "M6.2 4.6h11.6a3 3 0 0 1 3 3v8.8a3 3 0 0 1-3 3H6.2a3 3 0 0 1-3-3V7.6a3 3 0 0 1 3-3Z M9.4 4.6v14.8";
pub const PLUS_CIRCLE: &str =
    "M12 3.2a8.8 8.8 0 1 0 0 17.6 8.8 8.8 0 0 0 0-17.6Z M12 8.2v7.6 M8.2 12h7.6";
pub const SEARCH: &str = "M10.5 4.75a5.75 5.75 0 1 0 0 11.5 5.75 5.75 0 0 0 0-11.5Z M15 15l4.2 4.2";
pub const HISTORY: &str =
    "M20 11a8 8 0 0 0-14.9-4L3 10 M3 5v5h5 M4 13a8 8 0 0 0 14.9 4L21 14 M21 19v-5h-5";
pub const FOLDER_PLUS: &str = "M3.4 8.2a2 2 0 0 1 2-2h3.2l1.7 2h7.3a2 2 0 0 1 2 2v6.6a2 2 0 0 1-2 2H5.4a2 2 0 0 1-2-2V8.2Z M12 12.1v4.2 M9.9 14.2h4.2";
pub const FOLDER: &str =
    "M3.4 8.2a2 2 0 0 1 2-2h3.2l1.7 2h7.3a2 2 0 0 1 2 2v6.6a2 2 0 0 1-2 2H5.4a2 2 0 0 1-2-2V8.2Z";
pub const TERMINAL: &str = "M4 5.5h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z M7 9.5l3 3-3 3 M13 15h4";
pub const CHIP: &str = "M6 8h12a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2Z M9 11v2 M12 11v2 M15 11v2";
pub const LAYOUT: &str =
    "M5.5 6.5h13a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z";
pub const COPY: &str = "M9 9h9a2 2 0 0 1 2 2v9H11a2 2 0 0 1-2-2V9Z M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1";
pub const PAUSE: &str = "M8.5 5v14 M15.5 5v14";
pub const CLEAR: &str = "M5 7h14 M9 7V5.5h6V7 M6.5 7l.8 12h9.4l.8-12 M10 10.5v5 M14 10.5v5";
pub const FILTER: &str = "M4 5h16l-6.5 7.5V19l-3 1v-7.5L4 5Z";
pub const CLOSE: &str = "m6 6 12 12 M18 6 6 18";
pub const CHEVRON: &str = "m7 10 5 5 5-5";
pub const PLUS: &str = "M12 5v14 M5 12h14";
pub const BRAND: &str = "M6.2 5.6h11.6a2.6 2.6 0 0 1 2.6 2.6v7.6a2.6 2.6 0 0 1-2.6 2.6H6.2a2.6 2.6 0 0 1-2.6-2.6V8.2a2.6 2.6 0 0 1 2.6-2.6Z M7.4 13.3h1.4l1-2.2 1.4 3.8 1.1-2.6.9 1h1.4";

pub fn icon(path: &'static str, size: f32, color: Color) -> El {
    icon_stroke(path, size, color, 1.7)
}

pub fn icon_stroke(path: &'static str, size: f32, color: Color, width: f32) -> El {
    canvas(
        Shape::new()
            .view_box(24.0, 24.0)
            .stroke_svg(path, width, LineCap::Round, color),
    )
    .size(size, size)
}

pub fn dot(size: f32, color: Color) -> El {
    el().size(size, size).radius(size / 2.0).fill(color)
}

pub const SLIDERS: &str = "M4 7h8 M16 7h4 M4 12h2 M10 12h10 M4 17h10 M18 17h2 M14 5.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z M8 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z M16 15.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z";
pub const SUN: &str = "M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z M12 2v2 M12 20v2 M2 12h2 M20 12h2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M19.1 4.9l-1.4 1.4 M6.3 17.7l-1.4 1.4";
pub const MOON: &str = "M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z";
pub const MONITOR: &str = "M4 5h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M8 21h8 M12 17v4";
pub const CHECK: &str = "M5 12.5l4.5 4.5L19 7.5";
