# shared/ 共用領域規則

`shared/*.cjs` 放 renderer 與 Electron 主行程共用的純 CommonJS 函式（主行程 `require`，renderer `import`）。[領域詞彙](../CONTEXT.md) · [技術架構](../docs/技術架構說明.md)

## 加入條件

僅收斂兩端執行同一規則且輸入輸出皆為純資料的邏輯：

- 零相依（不用 Node 內建模組、npm、DOM、`window`、`document`）。
- 無 I/O，不讀寫全域或外部狀態。
- 以已知正解驗證規則並分別測兩端 caller。

## 模組清冊

| 檔案 | 責任 |
|---|---|
| `audio-groups.cjs` | 64 軌音訊群組、角色、語言碼、聲道順序與監聽降混係數 |
| `audio-loudness.cjs` | 音訊效果快照、母素材路徑、限制器濾鏡與聲量報告 |
| `channel-layout.cjs` | 來源 stream／channel 展開順序與聲道快取檔名 |
| `clip-fade.cjs` | 片段時長與淡入淡出時間窗 |
| `clip-visual.cjs` | 固定畫面來源時間、末格索引與靜態視覺判定 |
| `delivery-chapters.cjs` | MP4／MOV 書籤範圍、同時點合併與 FFmetadata |
| `delivery-formats.cjs` | 交付規格、固定預設、BD／XDCAM 模式、音訊編組與大小估算 |
| `delivery-frame-rate.cjs` | 標準 FPS、NTSC 有理數、格率解析與比對 |
| `delivery-resolution.cjs` | 交付尺寸、建議碼率與衍生 TC 規格 |
| `image-geometry.cjs` | 圖片與片段疊層幾何 |
| `media-source-clock.cjs` | 播放器與來源時間原點、裁切內微秒目標 |
| `performance-profile.cjs` | 低配備／平衡模式門檻、Proxy、FFmpeg 執行緒、快取與 UI 重繪預算 |
| `preview-proxy.cjs` | 桌面預覽 Proxy 高度上限與碼率 |
| `project-canvas.cjs` | 專案畫布寬高與像素額度 |
| `screen-text-options.cjs` | 畫面文字辨識品質預設、內建模型與寬度 |
| `text-encoding.cjs` | UTF-16LE BOM 編碼與 UTF-8／UTF-16 解碼 |

## 保留在各層的邊界

- renderer 淨化檔名，main 圍堵實體路徑與驗證檔案授權。
- HTML／CSS 與 ASS 共用生效樣式，各自序列化目標格式。
- Proxy 取消與等待子行程 `close` 留在主行程。

## 驗證要求

1. 兩端實際載入且通過 Vite dev 與單檔 build（`vite.config.mjs` 自動預打包本目錄）。[測試](../tests/viteSharedDevelopment.test.js)
2. Windows／macOS 封裝包含 `shared/**/*.cjs`，standalone watchdog 依賴項列入 `asarUnpack`。[測試](../tests/packageBuildConfig.test.js)
3. `npm run lint` 涵蓋 `shared/`。
