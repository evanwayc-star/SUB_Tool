# shared/ 共用領域規則

`shared/*.cjs` 存放 renderer（`import`）與 Electron 主行程（`require`）共用的零相依純 CommonJS 規則。[領域詞彙](../CONTEXT.md) · [技術架構](../docs/技術架構說明.md)

## 加入條件

- 兩端執行同一純資料規則，零外部相依（禁用 Node 內建模組、npm、DOM、`window`、`document`）。
- 無 I/O，不讀寫全域或外部狀態。
- 具邊界單元測試並同時驗證兩端 caller。

## 模組清冊

| 檔案 | 責任 |
|---|---|
| `audio-groups.cjs` | 64 軌音訊群組、角色與 layout 相容收斂、語言碼、聲道順序與監聽降混係數 |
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
| `text-encoding.cjs` | UTF-16LE BOM 編碼，以及 UTF-8／UTF-16／無 BOM Big5（CP950）回退解碼 |

## 各層獨立邊界

- Renderer 淨化顯示檔名；main 圍堵實體路徑與檔案授權。
- HTML／CSS 與 ASS 共用 `effStyle()`，各自序列化目標格式。
- 子行程取消與等待 `close` 留在主行程。

## 驗證要求

1. 通過 Vite dev 預打包與單檔 build（[測試](../tests/viteSharedDevelopment.test.js)）。
2. Windows／macOS 封裝包含 `shared/**/*.cjs`，獨立 watchdog 依賴列入 `asarUnpack`（[測試](../tests/packageBuildConfig.test.js)）。
3. `npm run lint` 涵蓋 `shared/`。
