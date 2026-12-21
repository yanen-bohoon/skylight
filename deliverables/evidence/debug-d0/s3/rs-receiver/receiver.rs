//! USB-connected EWM22M receiver. Emits one TEVA1 line per verified radio packet.

#![no_std]
#![no_main]

use esp_backtrace as _;
use esp_hal::gpio::{Level, Output, OutputConfig};
use esp_hal::time::{Duration, Instant};
use esp_hal::uart::{Config, Uart};
use esp_println::{Printer, println};
use firmware::{config, lora::Lora};
use teva_core::lora::{FrameDecoder, HEADER_LEN, MAX_PAYLOAD, MSG_TEV};
use teva_core::tev;

esp_bootloader_esp_idf::esp_app_desc!();

fn export(frame: &[u8]) {
    const PREFIX: &[u8] = b"\nTEVA1 ";
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut line = [0u8; PREFIX.len() + 2 * MAX_PAYLOAD + 1];
    line[..PREFIX.len()].copy_from_slice(PREFIX);
    let end = PREFIX.len() + 2 * frame.len();
    for (encoded, &byte) in line[PREFIX.len()..end].chunks_exact_mut(2).zip(frame) {
        encoded[0] = HEX[usize::from(byte >> 4)];
        encoded[1] = HEX[usize::from(byte & 0x0f)];
    }
    line[end] = b'\n';
    Printer::write_bytes(&line[..=end]);
}

#[esp_hal::main]
fn main() -> ! {
    let p = esp_hal::init(esp_hal::Config::default());
    let uart = Uart::new(
        p.UART2,
        Config::default().with_baudrate(config::LORA_UART_BAUDRATE),
    )
    .expect("EWM22M UART2 init")
    .with_tx(p.GPIO7)
    .with_rx(p.GPIO17);
    let (mut rx, tx) = uart.split();
    let mut lora = Lora {
        tx,
        reset: Output::new(p.GPIO5, Level::High, OutputConfig::default()),
        mode: Output::new(p.GPIO6, Level::High, OutputConfig::default()),
    };
    lora.reset_cold();
    lora.wake_fast();

    let mut decoder = FrameDecoder::new();
    let mut input = [0u8; 128];
    let mut frames = 0u64;
    let mut errors = 0u64;
    let mut next_status = Instant::now();
    let delay = esp_hal::delay::Delay::new();
    loop {
        match rx.read_buffered(&mut input) {
            Ok(0) => {
                if Instant::now() >= next_status {
                    println!(
                        "RX ready EWM22M 115200 frames={} uart_errors={}",
                        frames, errors
                    );
                    next_status = Instant::now() + Duration::from_secs(5);
                }
                delay.delay_millis(1);
            }
            Ok(count) => decoder.feed(&input[..count], |frame| {
                frames += 1;
                export(frame);
                if frame[0] == MSG_TEV {
                    if let Some(report) = tev::report_text(&frame[HEADER_LEN..frame.len() - 2]) {
                        println!("TEV_JSON: {}", report);
                    }
                }
            }),
            Err(_) => {
                decoder.reset();
                errors += 1;
            }
        }
    }
}
