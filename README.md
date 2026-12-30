# SUB Tool

多軌字幕、影音剪輯、64 軌混音與廣播規格交付工具（逐格時碼、AI 語音／畫面辨識、HTML／mpv／燒錄三路一致排版）。

**[下載最新版（Windows x64／macOS Apple Silicon）](https://github.com/evanwayc-star/SUB_Tool/releases/latest)** · [使用說明](docs/使用說明.md) · [版本紀錄](docs/版本變更紀錄.md)

![SUB Tool 工作區總覽](docs/images/workspace-overview.png)

## 平台與啟動

| 平台 | 支援範圍 |
| --- | --- |
| Windows x64 | 安裝包內建 FFmpeg、FFprobe、mpv、光碟工具與離線 OCR；支援全部交付格式。 |
| macOS Apple Silicon | 原生 arm64 DMG，含 FFmpeg／FFprobe、離線 OCR／Rust 畫面辨識與 VideoToolbox；不含 DVD／BD ISO 與航空 DMPES。[Mac 說明](docs/開發與驗證.md#apple-silicon-本機測試版) |
| 網頁版 | 適合輕量剪輯與字幕檔進出；MXF／MOV、多聲道、Proxy 與正式交付請用桌面版。 |

原始碼啟動（Node.js 24）：

```bash
npm ci
npm run electron
```

桌面熱更新先跑 `npm run dev`，另開終端跑 `npm run electron:dev`。[全部指令](docs/開發與驗證.md#1-指令)

## 文件導覽

| 主題 | 入口 |
| --- | --- |
| 操作、音訊與交付 | [使用說明](docs/使用說明.md) · [打點規則](docs/使用說明.md#3-核心流程) · [音訊與音量表](docs/使用說明.md#7-音訊) · [交付規格](docs/使用說明.md#影片與音訊交付) · [快捷鍵](docs/使用說明.md#11-常用快捷鍵) · [快取](docs/使用說明.md#proxy取消與換專案) |
| 聽打、AI 辨識與校對 | [播放倍率](docs/使用說明.md#播放倍率) · [語音與文本匹配](docs/使用說明.md#8-語音辨識與文本匹配) · [單格 OCR](docs/使用說明.md#播放點單格-ocr) · [範圍畫面辨識](docs/使用說明.md#辨識一段影片) · [字幕檢查](docs/使用說明.md#字幕檢查) |
| 開發、驗收與發版 | [開發與驗證](docs/開發與驗證.md) · [維護規則](AGENTS.md) · [領域詞彙](CONTEXT.md) · [版本變更紀錄](docs/版本變更紀錄.md) |
| 架構、主行程與時碼契約 | [技術架構說明](docs/技術架構說明.md) · [Electron 維護手冊](docs/Electron_維護手冊.md) · [FPS／時碼一致性](docs/FPS_時碼一致性.md) · [shared 規則](shared/README.md) |

授權：ISC。
