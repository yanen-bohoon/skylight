//! 明窗图标：逐条对照 0.4.0 的 SVG（`client-src/ui/glyphs.js` 与 `shell/window.html`）。
//! 不依赖图标字体，任何 DPI 下都是矢量；路径原文照搬，不画近似简化图形。

use rune::{Color, El, FillRule, LineCap, LineJoin, Shape, StrokeStyle, canvas, el, row};

/// 顶栏侧栏开关（shell/window.html: 17×17、1.7 描边、24 视框）。
pub const TOGGLE: &str = "M6.2 4.6h11.6a3 3 0 0 1 3 3v8.8a3 3 0 0 1-3 3H6.2a3 3 0 0 1-3-3V7.6a3 3 0 0 1 3-3Z M9.4 4.6v14.8";
/// `SearchGlyph`：circle cx=10.5 cy=10.5 r=5.75 + 斜线。
pub const SEARCH: &str = "M10.5 4.75a5.75 5.75 0 1 0 0 11.5 5.75 5.75 0 0 0 0-11.5Z M15 15l4.2 4.2";
/// `HistoryGlyph`。
pub const HISTORY: &str = "M4 12a8 8 0 1 0 2.3-5.7L4 8 M4 4v4h4";
/// `FolderPlusGlyph`。
pub const FOLDER_PLUS: &str =
    "M3.4 8.2a2 2 0 0 1 2-2h3.2l1.7 2h7.3a2 2 0 0 1 2 2v6.6a2 2 0 0 1-2 2H5.4a2 2 0 0 1-2-2V8.2Z M12 12.1v4.2 M9.9 14.2h4.2";
/// `FolderClosedGlyph`（16 视框、1px 描边；shell 项目行 16px）。
pub const FOLDER_CLOSED: &str = "M1.50439 3.11059C1.50439 2.55831 1.95211 2.1106 2.50439 2.1106H5.43389C5.67773 2.1106 5.91318 2.19969 6.09593 2.36113L7.71649 3.79265C7.89924 3.95409 8.1347 4.04319 8.3785 4.04319H13.4958C14.0481 4.04319 14.4958 4.4909 14.4958 5.04319V12.8894C14.4958 13.4417 14.0481 13.8894 13.4958 13.8894H2.50439C1.95211 13.8894 1.50439 13.4417 1.50439 12.8894V4.04319V3.11059Z M3.63501 7.66614H12.3647";
/// `FolderOpenGlyph`：展开态是填充路径（soft 16% + front + back），由 `folder_open` 使用。
const FOLDER_OPEN_SOFT: &str = "M2.55912 7.93683C2.67584 7.49906 3.0723 7.19446 3.52536 7.19446H13.6491C14.3061 7.19446 14.7846 7.81725 14.6153 8.45209L13.4411 12.856C13.3244 13.2938 12.9279 13.5984 12.4748 13.5984H2.35113C1.69411 13.5984 1.21562 12.9756 1.38489 12.3407L2.55912 7.93683Z";
const FOLDER_OPEN_FRONT: &str = "M13.6491 6.69446C14.6346 6.69453 15.3522 7.62895 15.0983 8.58118L13.9245 12.9845C13.7494 13.6412 13.1539 14.0988 12.4743 14.0988H2.35126C1.36574 14.0988 0.648153 13.1643 0.902044 12.212L2.07587 7.80774C2.25102 7.15128 2.84567 6.69455 3.52509 6.69446H13.6491ZM3.52509 7.69446C3.29865 7.69455 3.10004 7.84674 3.04169 8.06555L1.86786 12.4698C1.78345 12.7872 2.02285 13.0988 2.35126 13.0988H12.4743C12.7007 13.0988 12.8992 12.9463 12.9577 12.7277L14.1325 8.32336C14.2171 8.00598 13.9776 7.69453 13.6491 7.69446H3.52509Z";
const FOLDER_OPEN_BACK: &str = "M4.7666 1.90137C5.13227 1.90144 5.48571 2.03525 5.75977 2.27734L7.27246 3.61328C7.36379 3.69382 7.48174 3.73828 7.60352 3.73828H12.3994C13.2276 3.73841 13.8993 4.41005 13.8994 5.23828V6.7168C13.8183 6.70327 13.735 6.69436 13.6494 6.69434H12.8994V5.23828C12.8993 4.96233 12.6754 4.73841 12.3994 4.73828H7.60352C7.23781 4.73828 6.88446 4.60438 6.61035 4.3623L5.09766 3.02637C5.00636 2.94576 4.88838 2.90144 4.7666 2.90137H2.0498C1.77366 2.90137 1.5498 3.12523 1.5498 3.40137V9.78223L0.902344 12.2119C0.648452 13.1642 1.36604 14.0986 2.35156 14.0986H2.0498C1.2214 14.0986 0.549838 13.427 0.549805 12.5986V3.40137C0.549805 2.57294 1.22138 1.90137 2.0498 1.90137H4.7666Z";
/// PR-3 对象行：串口芯片图标（24 视框、1.5 描边）。
pub const CHIP_OBJECT: &str = "M7 7h10v10H7Z M9 3v4 M12 3v4 M15 3v4 M9 17v4 M12 17v4 M15 17v4 M3 9h4 M3 12h4 M3 15h4 M17 9h4 M17 12h4 M17 15h4";
/// PR-3 对象行：SSH 主机/服务器图标（24 视框、1.5 描边）。
pub const SERVER_OBJECT: &str = "M4 4h16v7H4Z M4 13h16v7H4Z M7 7.5h.01 M7 16.5h.01 M11 7.5h5 M11 16.5h5";
/// `TerminalGlyph`：rect x=3 y=4 w=18 h=16 rx=2 + 提示符。
pub const TERMINAL: &str = "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M7 9l3 3-3 3 M12 15h5";
/// `CopyGlyph`。
pub const COPY: &str = "M10 8h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3";
/// `PauseGlyph`：两根 3×14、rx=1 的竖条。
pub const PAUSE: &str = "M7.5 5h1a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z M15.5 5h1a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z";
/// `PlayGlyph`（暂停状态下切回继续）。
pub const PLAY: &str = "m8 5 10 7-10 7V5Z";
/// `ClearGlyph`。
pub const CLEAR: &str = "M5 7h14M9 7V5.5h6V7m-8 0 .8 12h8.4L17 7 M10 10.5v5M14 10.5v5";
/// `FilterGlyph`。
pub const FILTER: &str = "M4 5h16l-6.5 7.5V19l-3 1v-7.5L4 5Z";
/// `RenameGlyph`：24 视框铅笔（旧右键菜单 14px 线性图标）。
pub const RENAME: &str = "M4 20h4l10-10-4-4L4 16v4Z M13.5 6.5l4 4";
/// `CloseGlyph`。
pub const CLOSE: &str = "m6 6 12 12M18 6 6 18";
/// `ChevronGlyph`。
pub const CHEVRON: &str = "m6 9 6 6 6-6";
/// `CHECK`（自绘复选框勾）。
pub const CHECK: &str = "M5 12.5l4.5 4.5L19 7.5";
/// `NewChatGlyph`：16 视框、1px 描边的对话气泡加号（新会话大按钮）。
pub const NEW_CHAT: &str = "M2.37091 11.2501C1.58745 9.89288 1.32067 8.29835 1.61969 6.76006C1.91872 5.22177 2.76342 3.8433 3.99826 2.87846C5.2331 1.91362 6.77494 1.42737 8.33988 1.50925C9.90482 1.59113 11.3875 2.23562 12.5149 3.32406C13.6425 4.41269 14.3387 5.87206 14.4754 7.4334C14.612 8.99474 14.18 10.5529 13.2587 11.8209C12.3375 13.0888 10.9891 13.9813 9.46194 14.3337C8.18691 14.628 6.85895 14.5294 5.64989 14.0605C5.1712 13.8748 4.76962 13.4932 4.26534 13.3967C3.67413 13.2835 2.95257 13.5598 2.03794 14.3337 M8 5V11 M5 8H11";
/// `SettingsGlyph`（设置弹层标题图标）。
pub const SETTINGS: &str = "M4 7h16M4 17h16 M9 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z M15 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z";
/// 侧栏底部「设备管理」入口图标（shell/window.html 16×16、1.6 描边、24 视框）。
pub const DEVICE_TOGGLE: &str = "M5.6 5.2h12.8a2.4 2.4 0 0 1 2.4 2.4v7.8a2.4 2.4 0 0 1-2.4 2.4H5.6a2.4 2.4 0 0 1-2.4-2.4V7.6a2.4 2.4 0 0 1 2.4-2.4Z M7.4 20.4h9.2 M9.6 9.2v.5 M14.4 9.2v.5 M8.6 13.4h6.8";
/// `LayoutGlyph(mode: single)`：16 视框、1.8 描边。
pub const LAYOUT_SINGLE: &str = "M5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-13A1.5 1.5 0 0 1 5.5 4Z";
pub const LAYOUT_SPLIT: &str = "M5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-13A1.5 1.5 0 0 1 5.5 4Z M12 4.5v15";
/// Skylight 品牌图形（24×24，36 视框）：品牌包 `Skylight-Ink.svg` 的描边外框 + 实心两层，
/// 路径原文照搬（描边 1.8、圆头）。
const SKYLIGHT_MARK_STROKE: &str = "M4.4 25C4 24.3 4 23.7 4.3 22.3L6.8 10.6C7.4 7.8 9 6.4 11.9 6.4H27.9C30.7 6.4 32.1 8.1 31.5 10.9L28.4 25.4C27.8 28.2 26.2 29.6 23.3 29.6H19.9";
const SKYLIGHT_MARK_FILL: &str = "M19 11H27L22.49 19H19.9L18.96 15.95Q18.65 14.95 17.98 15.75L15.25 19H13.26ZM5 30.5L11.82 21H15.72Q16.15 21 16.42 20.67L17.78 19.05L18.18 20.35Q18.38 21 19.05 21H21.36L16 30.5Z";
/// CN-EN 字标中文组（品牌包 `Skylight-CN-EN-*.svg` 的 `translate(28 3.7)`）；画布原点在
/// x=28，只烘焙 y 偏移，x 保持组内坐标。描边 1.65 / 圆角连接，第三条 1.25。
const SKYLIGHT_CN_1: &str = "M 1 17.7 V 5.3 H 6 V 16.7 H 1 M 1 10.9 H 6 M 6.7 19.7 Q 9 17.3 9 12.7 V 4.7 H 15 V 17.9 Q 15 19.3 13.6 19.3 H 12 M 9 9.5 H 15 M 9 14.1 H 15";
const SKYLIGHT_CN_2: &str = "M 19 8.4 V 5.9 H 33 V 8.4 M 25.5 3.7 l 0.9 2.2 M 23.7 7.8 l -4.5 2 M 28.3 7.8 l 4.5 2 M 25.8 8.9 l -1 2.4 M 20.3 20.2 V 11.3 H 31.8 V 20.2 M 20.3 19.2 H 31.8";
const SKYLIGHT_CN_3: &str = "M 25 11.8 Q 24 13.7 21.8 14.9 M 24 13.4 H 29.5 Q 28 16.9 22 17.7 M 23.3 15 L 30 17.7";
/// 英文字标组（源 `translate(… 4)`）；画布原点在 x=28/68，只烘焙 y+4。
/// `g` 的镂空按源 SVG 的 `fill-rule="evenodd"` 单独绘制。
const SKYLIGHT_EN_WORDS: &[&str] = &[
    "M 10.2 6.1 L 8.6 7.8 C 7.6 6.9 6.5 6.4 5 6.4 C 3.6 6.4 2.8 7 2.8 8 C 2.8 10.6 10.6 9.1 10.6 14.2 C 10.6 16.9 8.4 18.4 5.3 18.4 C 3.1 18.4 1.2 17.6 0 16.2 L 1.6 14.4 Q 3.2 16.1 5.4 16.1 C 7.1 16.1 8 15.5 8 14.4 C 8 11.7 0.2 13.2 0.2 8.1 C 0.2 5.8 2.2 4.1 5.1 4.1 Q 8.2 4.1 10.2 6.1 Z",
    "M 12.4 4 H 14.9 V 12.1 L 18.5 8 H 21.45 L 17.3 12.4 L 21.8 18 H 18.75 L 15.8 14.1 L 14.9 15.2 V 18 H 12.4 Z",
    "M 22.55 8 H 25.25 L 27.65 15.1 L 30.1 8 H 32.7 L 28.3 19.4 Q 27.1 22.8 23.1 21.9 V 19.8 Q 25.5 20.3 26.2 18.1 Z",
    "M 34 4 H 36.5 V 18 H 34 Z M 39 8 H 41.5 V 18 H 39 Z M 39.6 4 H 42.2 L 41.4 6.5 H 38.8 Z",
    "M 56 4 H 58.5 V 9.2 C 60.8 6.5 65.5 7.5 65.5 11.9 V 18 H 63 V 12.4 C 63 9.1 58.5 9.3 58.5 12.5 V 18 H 56 Z",
    "M 68.3 5.3 H 70.8 V 8 H 73.6 V 10.2 H 70.8 V 14.5 Q 70.8 16.5 73.5 15.8 V 18 Q 68.3 19 68.3 14.7 V 10.2 H 66.9 V 8 H 68.3 Z",
];
const SKYLIGHT_EN_GE: &str = "M 51.1 8 H 53.5 V 17 C 53.5 22 48.3 23.6 43.8 20.9 L 44.8 19 Q 51 21.7 51 16.6 C 48.6 19.2 43.3 17.8 43.3 12.9 S 48.6 6.4 51.1 9.1 Z M 45.8 12.9 C 45.8 16.6 51.1 16.6 51.1 12.9 S 45.8 9.2 45.8 12.9 Z";
/// `SerialLogIcon`（新会话卡 SSH 项/标签等）：24 视框、1.5 描边 + 实心光标。
const SERIAL_FRAME: &str = "M6.2 4.2h13.2a3.2 3.2 0 0 1 3.2 3.2v9.2a3.2 3.2 0 0 1-3.2 3.2H6.2A3.2 3.2 0 0 1 3 16.6V7.4a3.2 3.2 0 0 1 3.2-3.2Z";
const SERIAL_WAVE: &str = "M4.8 14.6h1.8l1.1-2.7 1.6 4.6 1.4-3.3 1 1.4h1.6";
const SERIAL_CURSOR: &str = "M15.4 9.6v7.5l1.9-1.7 1.1 2.4 1.4-.6-1.1-2.4h2.3z";

/// 外观三选一 ThemeGlyph 的 16 网格素材（1.3px 描边）。
const THEME_LIGHT: &[&str] = &[
    "M8.00007 11.8117C10.1052 11.8117 11.8117 10.1052 11.8117 8.00007C11.8117 5.89499 10.1052 4.18848 8.00007 4.18848C5.89499 4.18848 4.18848 5.89499 4.18848 8.00007C4.18848 10.1052 5.89499 11.8117 8.00007 11.8117Z",
    "M13.3899 8H15.1499 M11.8115 11.8115L13.0556 13.0556 M8 13.3901V15.1501 M4.18868 11.8115L2.94458 13.0556 M2.6101 8H0.850098 M4.18868 4.18856L2.94458 2.94446 M8 2.6101V0.850098 M11.8115 4.18856L13.0556 2.94446",
];
const THEME_DARK: &str = "M14.1127 8.70663C14.2576 8.60602 14.4627 8.71355 14.4386 8.88834C14.2901 9.96567 13.8731 10.9912 13.2229 11.8692C12.479 12.8735 11.4613 13.6421 10.2917 14.0829C9.1222 14.5236 7.85038 14.6179 6.62865 14.3543C5.40692 14.0907 4.28709 13.4805 3.40332 12.5967C2.51955 11.7129 1.90931 10.5931 1.64572 9.37135C1.38212 8.14962 1.47635 6.87779 1.91711 5.70825C2.35787 4.5387 3.12647 3.52103 4.13083 2.77714C5.00878 2.12689 6.03433 1.70994 7.11166 1.5614C7.28645 1.5373 7.39397 1.74238 7.29337 1.88734C6.68703 2.76099 6.37885 3.81241 6.42313 4.88345C6.47392 6.11194 6.98471 7.27645 7.85413 8.14587C8.72355 9.01529 9.88805 9.52608 11.1166 9.57687C12.1876 9.62114 13.239 9.31296 14.1127 8.70663Z";
const THEME_SYSTEM: &str = "M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V11.5C1.5 12.0523 1.94772 12.5 2.5 12.5H13.5C14.0523 12.5 14.5 12.0523 14.5 11.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z M5 14.5H11";

/// ToolGlyph 默认：24 视框、1.8 描边（单位随元素尺寸缩放，与 SVG 一致）。
pub fn icon(path: &'static str, size: f32, color: Color) -> El {
    icon_stroke(path, size, color, 1.8)
}

/// 24 视框、给定用户单位描边宽度；画到 `size` 点时按 `size/24` 缩放。
pub fn icon_stroke(path: &'static str, size: f32, color: Color, width: f32) -> El {
    let points = width * size / 24.0;
    icon_box(
        Shape::new()
            .view_box(24.0, 24.0)
            .stroke_svg(path, points, LineCap::Round, color),
        size,
    )
}

/// 16 视框图标（新会话按钮 1px、项目文件夹 1px），描边按 `size/16` 缩放。
pub fn icon16(path: &'static str, size: f32, color: Color, width: f32) -> El {
    let points = width * size / 16.0;
    icon_box(
        Shape::new()
            .view_box(16.0, 16.0)
            .stroke_svg(path, points, LineCap::Round, color),
        size,
    )
}

pub fn icon_box(shape: Shape, size: f32) -> El {
    canvas(shape).size(size, size)
}

/// Skylight 独立图形（24×24，36 视框；描边 1.8 随尺寸缩放）。
pub fn skylight_mark(size: f32, color: Color) -> El {
    let k = size / 36.0;
    let shape = Shape::new()
        .view_box(36.0, 36.0)
        .stroke_svg(SKYLIGHT_MARK_STROKE, 1.8 * k, LineCap::Round, color)
        .fill_svg(SKYLIGHT_MARK_FILL, color);
    canvas(shape).size(size, size)
}

/// CN-EN 字标组合（142×24）：图形 24 + 4 间距 + 中文 34 + 6 间距 + 英文 74，
/// 与品牌包 `Skylight-CN-EN-*.svg` 的元素间距一致；`height` 同时缩放画布与描边。
pub fn skylight_cn_en(height: f32, color: Color) -> El {
    let k = height / 24.0;
    row()
        .key("brand-lockup")
        .items_center()
        .child(skylight_mark(24.0 * k, color))
        .child(skylight_cn_words(k, color).ml(4.0 * k))
        .child(skylight_en_words(74.0, k, color).ml(6.0 * k))
}

/// 纯英文备用字标（104×24）：图形 24 + 4 间距 + 英文 76（内容到 101.6，按源 104 画布留白）。
/// 当前侧栏 302 宽放得下 CN-EN；本版本保留给后续收紧侧栏时切换。
#[allow(dead_code)]
pub fn skylight_en(height: f32, color: Color) -> El {
    let k = height / 24.0;
    row()
        .key("brand-lockup-en")
        .items_center()
        .child(skylight_mark(24.0 * k, color))
        .child(skylight_en_words(76.0, k, color).ml(4.0 * k))
}

fn skylight_cn_words(k: f32, color: Color) -> El {
    let style = StrokeStyle::new()
        .with_cap(LineCap::Butt)
        .with_join(LineJoin::Round);
    let shape = Shape::new()
        .view_box(34.0, 24.0)
        .stroke_svg_styled(SKYLIGHT_CN_1, 1.65 * k, &style, color)
        .stroke_svg_styled(SKYLIGHT_CN_2, 1.65 * k, &style, color)
        .stroke_svg_styled(SKYLIGHT_CN_3, 1.25 * k, &style, color);
    canvas(shape).size(34.0 * k, 24.0 * k)
}

fn skylight_en_words(width: f32, k: f32, color: Color) -> El {
    let mut shape = Shape::new().view_box(width, 24.0);
    for path in SKYLIGHT_EN_WORDS {
        shape = shape.fill_svg(path, color);
    }
    shape = shape.fill_svg_with(SKYLIGHT_EN_GE, FillRule::EvenOdd, color);
    canvas(shape).size(width * k, 24.0 * k)
}

/// SerialLogIcon（24 视框、1.5 描边 + 实心光标）。
pub fn serial_log(size: f32, color: Color) -> El {
    let k = size / 24.0;
    let shape = Shape::new()
        .view_box(24.0, 24.0)
        .stroke_svg(SERIAL_FRAME, 1.5 * k, LineCap::Round, color)
        .stroke_svg(SERIAL_WAVE, 1.5 * k, LineCap::Round, color)
        .fill_svg(SERIAL_CURSOR, color);
    canvas(shape).size(size, size)
}

/// ThemeGlyph（16 视框、1.3 描边）。
pub fn theme(mode: usize, size: f32, color: Color) -> El {
    let k = 1.05 * size / 16.0;
    let mut shape = Shape::new().view_box(16.0, 16.0);
    match mode {
        0 => {
            for path in THEME_LIGHT {
                shape = shape.stroke_svg(path, k, LineCap::Round, color);
            }
        }
        1 => {
            shape = shape.stroke_svg(THEME_DARK, k, LineCap::Round, color);
        }
        _ => {
            shape = shape.stroke_svg(THEME_SYSTEM, k, LineCap::Round, color);
        }
    }
    canvas(shape).size(size, size)
}

/// 展开态项目文件夹（`FolderOpenGlyph`，填充路径：front-soft 16% + front + back）。
pub fn folder_open(size: f32, color: Color) -> El {
    let shape = Shape::new()
        .view_box(16.0, 16.0)
        .fill_svg(FOLDER_OPEN_SOFT, color.alpha(0.16))
        .fill_svg(FOLDER_OPEN_FRONT, color)
        .fill_svg(FOLDER_OPEN_BACK, color);
    canvas(shape).size(size, size)
}

pub fn dot(size: f32, color: Color) -> El {
    el().size(size, size).radius(size / 2.0).fill(color)
}

/// 原生 select 的实心下拉三角（宽 w、高 h）。
pub fn tri_down(w: f32, h: f32, color: Color) -> El {
    let path = format!("M0 0H{w}L{} {h}Z", w / 2.0);
    let shape = Shape::new()
        .view_box(w, h)
        .fill_svg(&path, color);
    canvas(shape).size(w, h)
}

/// R5 §4/§7：旧 `.dsl-select` 的 chevron——`appearance:none` + 两个 4px 渐变箭头，
/// 拼成宽 8、高 4 的 V（`background-position: right 11px/7px, top 13px`）。
pub fn select_chevron(color: Color) -> El {
    let shape = Shape::new()
        .view_box(8.0, 4.0)
        .stroke_svg("M0.5 0.5L4 3.5L7.5 0.5", 1.0, LineCap::Butt, color);
    canvas(shape).size(8.0, 4.0)
}

/// 原生复选框的勾（13 网格路径，描边约 1.7px）。
pub fn check_mark(size: f32, color: Color) -> El {
    let shape = Shape::new()
        .view_box(13.0, 13.0)
        .stroke_svg("M2.2 6.9L4.8 9.4L10.4 2.6", 1.8 * size / 13.0, LineCap::Round, color);
    canvas(shape).size(size, size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::Path;

    /// 品牌包路径在 Rune 解析器里必须落成可绘制子路径（非空、至少两点），
    /// 防止 SVG 路径手工转写后出现空图形。
    #[test]
    fn skylight_brand_paths_parse_to_drawable_subpaths() {
        let mut paths = vec![
            SKYLIGHT_MARK_STROKE,
            SKYLIGHT_MARK_FILL,
            SKYLIGHT_CN_1,
            SKYLIGHT_CN_2,
            SKYLIGHT_CN_3,
            SKYLIGHT_EN_GE,
        ];
        paths.extend(SKYLIGHT_EN_WORDS.iter().copied());
        for d in paths {
            let path = Path::from_svg(d);
            assert!(!path.is_empty(), "brand path parsed empty: {d}");
            assert!(
                path.subpaths.iter().all(|sub| sub.points.len() >= 2),
                "brand path has a one-point subpath: {d}"
            );
        }
    }
}
