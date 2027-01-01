# SUB Tool Electron 維護手冊

主行程、IPC、原生工具與交付維護參考；操作見[使用說明](使用說明.md)，renderer 架構見[技術架構](技術架構說明.md)，發版見[開發與驗證](開發與驗證.md)。

| 主題 | 入口 |
|---|---|
| 安全隔離、檔案能力與密文設定 | [§2 安全與檔案能力](#2-安全與檔案能力) · [§3 Preload／IPC](#3-preloadipc-介面) |
| Proxy、NAS 快取、波形與原音電平 | [媒體 intake](#媒體-intake) · [Proxy GPU](#proxy-的-gpu-路徑) · [原音電平](#原音電平取樣) |
| 交付規格、原子提交與匯出佇列 | [交付](#交付) · [§6 匯出佇列](#6-匯出佇列) |
| mpv、macOS、封裝與排查 | [§5 mpv 與 macOS](#5-mpv-嵌入整合windows) · [§7 打包](#7-打包與發布) · [§8 排查](#8-排查) |

## 1. 系統總覽

Renderer 經 `contextBridge` 呼叫 `electron/main.js`（以下模組皆位於 `electron/`）：

| 領域 | 模組 |
|---|---|
| 授權、檔案與設定 | `file-authority.js`、`ipc-guards.js`、`project-file-authority-engine.js`、`file-commit-coordinator.js`、`file-content-evidence.js`、`native-file-dialog.js`、`directory-output.js`、`style-directory-import.js`、`screenshot-output.js`、`settings-file.js`、`project-draft-store.js`、`local-resource.js` |
| 探測、intake 與波形 | `mother-source-evidence.js`、`media-probe.js`、`media-source-clock.js`、`media-intake-runtime.js`、`source-waveform-{task,worker}.js`、`continuous-source-waveform.js`、`continuous-waveform-cache.js`、`waveform-display-peaks.js`、`clip-{frame,audio}-cache.js` |
| 音訊、語音與辨識 | `native-audio-meter.js`、`audio-normalization-runtime.js`、`audio-effect-cache.js`、`vocal-waveform-runtime.js`、`speech-audio-{reader,compressor}.js`、`scene-cut-runtime.js`、`{frame,screen}-text-runtime.js`、`frame-text-paddle.js`、`screen-text-settings.js`、`local-{screen-text-engine,vision-gpu}.js`、`vision-opencv-ops.js`、`hybrid-cloud-ocr.js`、`paddle-server-models.js`、`card-vision/` |
| 視窗、mpv 與交付 | `mpv-{host,window-region,audio-mix}.js`、`mixer-window.js`、`compare-window.js`、`ui-zoom.js`、`macos-menu.js`、`delivery-{consent,preparation,runner,verification,space}.js`、`export-{plan,queue,watchdog,lease,artifact}.js`、`ffmpeg-execution-engine.js`、`queue-store.js`、`owned-output-handle.js`、`process-monitor.js`、`power-save-guard.js`、`diagnostic-log.js` |

## 2. 安全與檔案能力

全視窗強制 `contextIsolation: true`、`nodeIntegration: false`、`webSecurity: true`，所有輔助視窗（`mixerWindow`、`compareWindow`、`queueWin`、`queue-confirmation`、`mpv` 的 `hostWin`／`guideWin`）皆啟用 `sandbox: true` 與 CSP；主行程依 `isMainWindowSender`／`isQueueWindowSender`、實體路徑與 `FileAuthority` 重核，renderer 字串不具提權效力。

- **拖放與本機 URL**：經 `webUtils.getPathForFile()` 取路徑；媒體走 `fs:authorizeDroppedFile`，專案走 `project:openDroppedFile` 由 main 讀取可信 bytes；樣式目錄拒絕 symlink／junction。`subtool-local:` 隨機 token 每次核對 `canExposeFileURL()`，內部暫存文件於視窗關閉時呼叫 `revokeInternalDocument()` 撤銷。
- **原子提交與不分大小寫卷宗互斥**：`export-lease.js` 探測目標目錄是否為不分大小寫卷宗（Windows NTFS、macOS 預設 APFS），並與 `export-queue.js`、`file-commit-coordinator.js`、`directory-output.js` 共用正規化摺疊鍵，阻擋大小寫別名並行寫入或覆寫（Linux 區分大小寫卷宗維持精確區分）。寫檔皆以 `wx`/`wx+` 建暫存、`fsync/close` 驗 SHA-256 後同目錄 rename。
- **白名單與密文**：`ipc-guards.js` 對 `keys:save`（鍵數、長度與觸發欄位）與 `config:save`（含布林偏好、`waveGain`、`subPresets` 筆數／樣式欄位與 `subtitleDictionary` 字詞上限／去重）執行白名單淨化；`screen-text-settings.json` 與 `speech-credentials.json` 以 `safeStorage` 加密儲存，明文不進 argv、快取或 renderer。

## 3. Preload／IPC 介面

所有 preload（[preload.js](../electron/preload.js)、[mixer-preload.js](../electron/mixer-preload.js)、[queue-preload.js](../electron/queue-preload.js)、[compare-preload.js](../electron/compare-preload.js)）的 `on*` 監聽器一律驗證回呼型別並回傳 `() => ipcRenderer.removeListener(...)` 取消函式，絕不暴露 `ipcRenderer` 或 Electron event。

| 類別 | 核心介面 |
|---|---|
| 媒體與波形 | `probe`、`mediaSourceKey`、`ingest`／`streamIngest`、`prepareSourceWaveform`、`releaseStream`、`cacheInfo`／`cacheClearAll` |
| 聲道與效果 | `audioSourceFingerprint`、`vocalWaveFingerprint`、`normalizeAudio`／`analyzeAudioLoudness`、`audioEffectPeaks`、`releaseAudioEffect` |
| 語音與畫面辨識 | `speechAudioRead`／`Cancel`、`speech:cloud-request`；`planScreenText`、`recognizeScreenText`、`recognizeFrameText`／`cancelFrameText` |
| 交付與視窗 | `beginDeliveryTargetRequest` → `prepareDeliveryTargets` → `exportVideo` → `finishDeliveryTargetRequest`、`stopExport(jobId)`、`openJobOutput(jobId)`、`project:{save,list,read,discard}Draft*`、`recent:{setPinned,pruneMissing}`、`cancelCloseApp` |

## 4. ffmpeg／ffprobe 整合

正式包限用內建執行檔：Windows 位於 `electron/ffmpeg/`（光碟工具用 `native:prepare:disc`），macOS arm64 位於 `electron/ffmpeg/darwin-arm64/`（`native:prepare:mac`）。`media-probe.js` 並行上限 2，取消與逾時皆等待子行程 `close`；選檔子行程 `native-file-dialog.js` 於退出時等待全部 `close` 後才清理暫存目錄。

### 媒體 intake

- **排程與成長串流**：綁定 sender、`sessionId`、`requestId`；無 mpv 平台單支 FFmpeg 同步產出成長 fMP4 Proxy、48 kHz mono FLAC MIX 與獨立聲道；`≥8` 分鐘背景 Proxy 按 120s 分段續算並帶 `-write_tmcd 0`。
- **連續波形與來源證據**：worker 寫 4000 Hz mono 16-bit 並以 `Int16Array` 快徑求 100 Hz 峰值；`partial.wav`＋`checkpoint.json` 續算驗前綴 SHA 並重解 3s 比對末 1s PCM。`.subtool_Cache` 支援本機 `source-v3`、NAS `source-v4-shared-file` 與全文 `source-v3-sha256`。
- **辨識子行程與 WebGPU**：非 Windows 終止畫面辨識子行程時若 `-pid` 群組信號失敗必補殺 `child.kill('SIGKILL')`，抽格取消或失敗時主動銷毀暫停中的 `stdout` 防管線死鎖；`local-vision-gpu.js` 區分主動 `stop()` 與永久失敗、核對 IPC sender 並支援 `AbortSignal` 取消排隊推論。

### 原音電平取樣

快取接管前由 `native-audio-meter.js` 唯讀解碼 48 kHz Float32（50 ms 求峰、renderer 每 100 ms 單飛輪詢），換源、接管或 1s 閒置即停；人聲波形由 `vocal-waveform-runtime.js` 每次讀 `≤36s` 44.1 kHz 立體聲。

### 交付

`delivery-runner.js` 核驗授權、空間（`delivery-space.js`）、覆寫收據與編碼器／濾鏡（啟用燒入時間碼時由 `ffmpeg-execution-engine.js` 預檢 `drawtext` 濾鏡），再由 `export-plan.js` 編譯 argv。

- **原子提交與復原**：`output-leases/<hash>.lock/owner.json` 鎖定輸出路徑，`wx` 建 stage，`delivery-verification.js` 驗容器、片長、codec、畫格數與 WAV PCM 後同目錄 rename；異常重啟核對 PID 與 stage 身分才清理私有半成品。
- **解碼原則**：正式交付、相容 Proxy、切鏡與 OCR 皆用多核 CPU 解碼（禁用 `-hwaccel auto` 避 Windows DXVA2／D3D11VA 凍幀）；僅 NVIDIA SDR Proxy 走顯式 CUDA 管線。

#### Proxy 的 GPU 路徑

依效能模式建參數（平衡 `720p/2000k/GOP2`，低配備 `480p/1000k/GOP4` 限 `≤2` 執行緒與 `BELOW_NORMAL`），SDR 優先 CUDA／NVENC 或 VideoToolbox，失敗逐級回退 `libx264` 並試編碼驗證真畫格。

#### 廣播、航空與光碟封裝規格

| 格式 | 核心規格 |
|---|---|
| MOD-FHD | CPU `libx264` 1920×1080 29.97 TFF High@4.1 7280k CBR（GOP ≤32、AUD/HRD），TS 7980k（PID 4131/4130/1280），AAC-LC Stereo 48k 256k（無平衡自動 −18 LUFS／−12 dBTP） |
| XDCAM HD 50 NTSC | MXF OP1a 1920×1080 1:1 MPEG-2 4:2:2（`yuv422p`）50M CBR BT.709，29.97p／29.97i TFF／23.976p；48 kHz 24-bit PCM 離散單聲道（≤16 ch） |
| 航空 MPG | 188B MPEG-TS `.mpg`（PMT `0x3f`、V/PCR `0x30`、A `0x31`）。**exW**：640×360 29.97p 500k/2M VBR、AAC 64k、音訊提前 0.35s；**DMPES**：720×480 32:27 29.97p CBR 1.5M/4M、AAC 128k、音訊提前 0.1s |
| DVD／BD ISO | **DVD**：MPEG-2 720×480 TFF、`dvdauthor`＋`mkisofs` UDF 1.02；**BD**：AVC 1080p/i、`tsMuxeR` UDF 2.50。無選單首播 title 1，驗 UDF CRC |

## 5. mpv 嵌入整合（Windows）

- **Windows mpv**：`electron/mpv/` 內含 `mpv.exe`；每次啟動獨立 pipe／log／ASS，等 `playback-restart` 與有限 `time-pos` 就緒；`mpv:setImageGuide` 將結構化幾何與白名單圖片 URL（`subtool-local:`、`file:///`、`data:image/`）經主行程驗證後交 `guideWin` 以純 DOM 建立疊層（禁用 `innerHTML`），並維持永久滑鼠穿透。
- **macOS Apple Silicon**：`macos-menu.js` 與 `before-quit` 統一保護未存檔專案與進行中佇列；`export-watchdog` Unix socket 限 `≤96` bytes 並正規化 `/var` symlink；預覽走 HTML／WebCodecs（`mpv.detect()` 回不支援）。

## 6. 匯出佇列

`export-queue.js` 狀態機為 `queued → running → done/failed`（停止先經 `stopping`），由記憶體 `activeRunnerOutputs` 與磁碟 lease 雙重保證同路徑（含不分大小寫別名）互斥，並通過有界窮舉 BFS 8 項不變量形式驗證。`queue-store.js` 分離 live state、終態 journal 與 `history.json`（損毀自動備份 `.corrupt-<uuid>`）。`power-save-guard.js` 以引用計數統一管理佇列、成長串流完整背景轉檔、切鏡與辨識期間的 `powerSaveBlocker('prevent-app-suspension')`，同步更新主視窗與佇列視窗工作列／Dock 進度條並於批次結束發送系統通知。

## 7. 打包與發布

[package.json](../package.json) 將 `shared/`、watchdog／lease／artifact 與離線 WebGPU ONNX／WASM runtime 列入 `asarUnpack`；`extraResources` 包含字型、`frame-ocr/` 與 `card-vision/`（附自動生成之第三方授權聲明）。發版流程見[開發與驗證 §2](開發與驗證.md#2-建置與發版流程)。

## 8. 排查

| 現象 | 排查重點 |
|---|---|
| 啟動、燒碼或原生工具失敗 | 查 `status()`、`drawtext` 濾鏡預檢、`mpv.detect()`、ASAR／`asarUnpack` 與 `shared/` 封裝 |
| 畫面文字辨識異常或卡住 | 查 `resources/card-vision`、金鑰就緒狀態、FFmpeg `stdout` 釋放與連續 checkpoint |
| 波形重算或 NAS 唯讀缺件 | 核來源證據、`checkpoint.json`、PCM SHA、續算 overlap 與資料夾寫入權限 |
| 換專案殘留 Proxy 或閃舊畫面 | 查 session／request 取消、Range lease、`mpv` 載體對齊與實際可見 presenter |
| 殘留 `.tmp`／鎖檔或無法重試 | 查 `owner.json`、大小寫別名碰撞、PID／pipe 與 journal；身分不明保留現場並改名重送 |
