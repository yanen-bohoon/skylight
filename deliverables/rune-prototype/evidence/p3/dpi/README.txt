高 DPI 补测
- 原型 headless：--scale 1.5 → 1920×1230；--scale 2 → 2560×1640；逻辑矩形（tree JSON）与 1× 完全一致：
  sidebar 302、device-card 978×93、tabs 41、pane-actions 35、log 968×550、send-input 683.48×28。
- 安装版对照：本机屏幕 1920×1080，--force-device-scale-factor=1.5/2 时窗口被工作区钳制：
  DPR1.5 → 逻辑视口 1280×694（PNG 1920×1041）；DPR2 → 1023×640（PNG 2046×1280）。
  所以无法在本机拿到 DPR>1 的 1280×820 安装版基准；安装版截图仅作“被屏幕钳制”的证据，不作 1:1 闸门。
- 真实用户数据在两次安装版采集中保持不变（capture-facts.json）。
