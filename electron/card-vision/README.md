# 畫面文字辨識原生引擎（card-vision）

Rust 原生核心（`video.rs`、`llm.rs`、`stitcher.rs`、`pipeline.rs`），負責五區追蹤、自適應抽幀、雲端視覺辨識、複檢、字形校對與字卡／對白分類。引擎一律回報來源秒數，時間軸映射與格網吸附由 renderer 處理。[建置指令](../../docs/開發與驗證.md#1-指令) · [操作說明](../../docs/使用說明.md#辨識畫面文字)

## 行程協定

單行程單工作。stdin 首行 JSON 傳入來源路徑、來源 `start`／`end`、取樣率、語言、模型、寬度與可選 `region`（正規化 `x, y, width, height`）；Electron main 注入影音工具、快取路徑與辨識金鑰（預覽免金鑰）。

- `operation: "plan"`：僅本機追蹤、取樣與快取比對，回傳計畫、來源秒數與裁切 JPEG。
- 一般辨識：NDJSON 輸出 `progress`、`checkpoint`、`result`（含 `kind`／`slot`）與 `metrics`（初掃／複檢命中、張次、實際新增請求與 token）。
- `maxNewRequests`：限制新增 HTTP 請求（含重試；`0` 僅讀快取），快取寫入失敗即報錯。
- 中斷保留：stdin 送 `{"type":"checkpoint"}` 取最新連續完成段，其餘由 Electron 結束行程樹。

## 品質與快取策略

- 依主預覽規則取首條非封面視訊流，追蹤、初掃與複檢共用同串流、旋轉方向與方形像素縮圖；疑難視窗送複檢。
- `contentMode` 預設 `faithful`（保留字卡、少數對白與長駐角標，略過會改字的純文字校對）；`variety` 採綜藝精簡與校字，兩模式共用原始視覺快取。
- 快取鍵涵蓋來源、範圍、取樣、幾何策略、區域與模型，重跑只補缺窗。

## 驗證

```bash
npm run native:prepare:card-vision
node scripts/acceptance/verify-screen-text-native.js --offline
cargo test --manifest-path electron/card-vision/Cargo.toml --locked
```

- **雲端抽測**：同腳本帶 `<影片> <起點秒> <秒長>`（上限 30 秒，`SUBTOOL_VISION_PROVIDER=gemini` 切 Gemini、`SUBTOOL_VISION_TEST_KEY_STDIN=1` 經 stdin 給金鑰）。
- **SRT 離線評測**：`subtool-card-vision --evaluate <參考.srt> <辨識.srt> [起點秒 終點秒]`，以一對一配對計算字錯率、短卡召回、誤報與時間軸相似度。
- **舊參考限制**：取消補幀上限後，舊 75–131 秒樣本取樣自 136 增至 185 張，`offline_v3_fixture` 無法再以舊 14 則快取證明全流程等價；品質驗收須對照來源畫格，藝術字與動畫標題仍可能誤讀。
