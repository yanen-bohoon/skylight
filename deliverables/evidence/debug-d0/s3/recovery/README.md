# 发送机恢复原件（只读副本）

- 来源：`D:/BHDJ/G030_TEVAE/TEVAE_ESP32/build_prod/`，与 `releases/esp32-node/` 逐字节一致。
- `TEVAE_ESP32.bin`：app-only，440,640 B，SHA256 `a42e5b04233be39394690de3761f2080365588c090df3d90fd44d509363b5404`。
- `TEVAE_PROD_full.bin`：merged bootloader+partition+app，506,176 B，SHA256 `d8637452e7f78007561d1ff814e0a52a22a94c8ca89f12c5e69686b24e27d4fa`。

## 恢复（未执行）

优先 app-only（保留 NVS/分区表/bootloader）：

```powershell
python -m esptool --chip esp32s3 --port <PORT> --baud 460800 `
  --before default_reset --after hard_reset `
  write_flash 0x10000 <本目录>\TEVAE_ESP32.bin
```

仅当 app-only 不兼容/失败时，才考虑 merged full（写 0x0）；不执行 `erase_flash`、不改 eFuse/NVS。
