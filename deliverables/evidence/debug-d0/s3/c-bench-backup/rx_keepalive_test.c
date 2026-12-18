#include <stdio.h>
#include <string.h>
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "app_config.h"
#include "bsp_power.h"
#include "bsp_lora.h"

static const char *TAG = "RX_KEEPALIVE";

static uint16_t lora_crc16(const uint8_t *data, size_t len)
{
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < len; i++) {
        crc ^= (uint16_t)data[i] << 8;
        for (int b = 0; b < 8; b++) {
            crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
        }
    }
    return crc;
}

static void rx_process_packet(const uint8_t *buf, int n)
{
    if (n < 12) {
        ESP_LOGW(TAG, "RX_SHORT len=%d", n);
        return;
    }

    uint8_t type = buf[0];
    uint16_t base_id = (uint16_t)((buf[1] << 8) | buf[2]);
    uint16_t msg_id = (uint16_t)((buf[3] << 8) | buf[4]);
    uint16_t idx = (uint16_t)((buf[5] << 8) | buf[6]);
    uint16_t total = (uint16_t)((buf[7] << 8) | buf[8]);
    uint8_t data_len = buf[9];

    if (n < 12 + data_len) {
        ESP_LOGW(TAG, "RX_TRUNC len=%d need=%d", n, 12 + data_len);
        return;
    }

    uint16_t crc_calc = lora_crc16(buf, 10 + data_len);
    uint16_t crc_recv = (uint16_t)((buf[10 + data_len] << 8) | buf[11 + data_len]);
    char payload[192];
    size_t copy = data_len < sizeof(payload) - 1 ? data_len : sizeof(payload) - 1;
    memcpy(payload, &buf[10], copy);
    payload[copy] = 0;

    bool printable = true;
    for (size_t i = 0; i < copy; i++) {
        if (payload[i] < 0x20 || payload[i] > 0x7E) {
            printable = false;
            break;
        }
    }

    if (printable) {
        ESP_LOGI(TAG,
                 "RX_PKT type=0x%02X base=0x%04X msg=%u idx=%u/%u len=%u crc=%s data=\"%s\"",
                 type, base_id, msg_id, idx, total, data_len,
                 (crc_calc == crc_recv) ? "OK" : "BAD",
                 payload);
    } else {
        ESP_LOGI(TAG,
                 "RX_PKT type=0x%02X base=0x%04X msg=%u idx=%u/%u len=%u crc=%s hex=%02X %02X %02X %02X",
                 type, base_id, msg_id, idx, total, data_len,
                 (crc_calc == crc_recv) ? "OK" : "BAD",
                 buf[10], data_len > 1 ? buf[11] : 0,
                 data_len > 2 ? buf[12] : 0, data_len > 3 ? buf[13] : 0);
    }
}

void app_main(void)
{
    bsp_power_init(PIN_TEMP_PWR_EN, PIN_CAM_PWR_EN, PIN_G030_PWR_EN);

    esp_err_t err = bsp_lora_init(PIN_LORA_TXD, PIN_LORA_RXD,
                                  PIN_LORA_RESET, PIN_LORA_MODE);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "LoRa init failed: %s", esp_err_to_name(err));
        while (1) vTaskDelay(pdMS_TO_TICKS(1000));
    }
    bsp_lora_set_mode(false);

    ESP_LOGI(TAG, "RX_KEEPALIVE READY port=115200 lora=62.5k");

    uint32_t alive = 0;
    uint32_t rx_total = 0;
    int64_t t0 = esp_timer_get_time();

    while (1) {
        alive++;
        ESP_LOGI(TAG, "RX_ALIVE n=%lu uptime=%lldms rx_bytes=%lu",
                 (unsigned long)alive,
                 (long long)((esp_timer_get_time() - t0) / 1000),
                 (unsigned long)rx_total);

        uint8_t buf[256];
        int n = bsp_lora_read(buf, sizeof(buf), 100);
        if (n > 0) {
            rx_total += (uint32_t)n;
            rx_process_packet(buf, n);
        }

        vTaskDelay(pdMS_TO_TICKS(5000));
    }
}
