//! 中文渲染与字体回退的冒烟夹具（第一单元风险取证，不是产品 UI）。
//!
//! 用 Rune 真实的文本栈与渲染器跑一张 640×360 的图：中文标题、中文正文、等宽端点里
//! 夹中文（验证 mono→CJK 回退）、以及一个带中文初值的输入框（验证 TextEdit 的 CJK 排版）。
//! 运行：`rune-cjk-smoke.exe --snap cjk.png`（headless，不依赖桌面）。

use rune::tok::{self, type_};
use rune::{AppSpec, Cx, El, TextEdit, col, el, text, text_input};

struct State {
    field: TextEdit,
}

impl Default for State {
    fn default() -> Self {
        Self { field: TextEdit::new("明窗：串口就绪 (COM3 · 115200)") }
    }
}

fn view(s: &State, _: &mut Cx<State>) -> El {
    let t = tok::theme(true);
    col()
        .w_full()
        .h_full()
        .gap(14.0)
        .padding(24.0)
        .fill(t.bg)
        .child(text("明窗 Skylight：中文渲染冒烟").font(type_::TITLE).color(t.text))
        .child(text("设备温度 23.5℃ · 湿度 41% · 状态：已连接").font(type_::BODY).color(t.text))
        .child(
            text("COM3 · 115200 · 中文回退：波特率、校验位、流控")
                .font(type_::LABEL)
                .color(t.text),
        )
        .child(text("日志：AT+RESET → ready；等待下一次心跳").font(type_::BODY).color(t.text))
        .child(
            el().w_full().padding(8.0).radius(8.0).fill(t.card).child(
                text_input(&s.field, type_::BODY)
                    .w_full()
                    .on_edit(|s: &mut State| &mut s.field),
            ),
        )
}

fn main() {
    rune::run(AppSpec::<State> {
        ..AppSpec::new("Rune CJK Smoke", (640.0, 360.0), State::default, view)
    });
}
