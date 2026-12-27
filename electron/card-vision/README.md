# 畫面文字辨識原生引擎（card-vision）

Rust 原生核心（`video.rs`、`llm.rs`、`stitcher.rs`、`pipeline.rs`），負責五區追蹤、自適應抽幀、雲端視覺辨識、疑難窗複檢、校字與字卡／對白分類。一律回報來源秒數，時間軸映射與格網吸附由 renderer 處理。[建置指令](../../docs/開發與驗證.md#1-指令) · [操作說明](../../docs/使用說明.md#辨識畫面文字)

## 行程協定

單行程單工作。stdin 首行 JSON 傳入來源路徑、`start`／`end`、取樣率、語言、模型、寬度與可選正規化 `region`；Electron main 注入影音工具、快取目錄與金鑰（`plan` 免金鑰）：

- `operation: "plan"`：本機追蹤、取樣與快取比對，回傳張數計畫與預覽 JPEG。
- 一般辨識：NDJSON 串流 `progress`、`checkpoint`、`result`（含 `kind`／`slot`）與 `metrics`；`maxNewRequests: 0` 僅讀快取。
- 中斷保留：stdin 送 `{"type":"checkpoint"}` 取回起點連續完成段，其餘由主行程結束行程樹。

## 快取與模式

- 固定採用主預覽首條非封面視訊流，統一旋轉方向與方形像素縮圖。
- `contentMode` 預設 `faithful`（完整保留字卡、對白與角標）；`variety` 啟用綜藝精簡與校字，共用底層視覺快取。

## 驗證

```bash
npm run native:prepare:card-vision
node scripts/acceptance/verify-screen-text-native.js --offline
cargo test --manifest-path electron/card-vision/Cargo.toml --locked
```

- 雲端抽測：`node scripts/acceptance/verify-screen-text-native.js <影片> <起點秒> <秒長>`（上限 30 秒，`SUBTOOL_VISION_PROVIDER=gemini`、`SUBTOOL_VISION_TEST_KEY_STDIN=1`）。
- 離線評分：`subtool-card-vision --evaluate <參考.srt> <辨識.srt> [起點秒 終點秒]`。
