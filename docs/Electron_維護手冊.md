# SUB Tool Electron 維護手冊

主行程、IPC、原生工具與交付維護參考；完整方法簽名見各 preload。

| 主題 | 入口 |
|---|---|
| 安全、檔案授權與設定持久化 | [§2 安全與檔案能力](#2-安全與檔案能力) |
| Preload／IPC 與獨立視窗 | [§3 Preload／IPC](#3-preloadipc-介面) |
| Proxy、NAS 快取、波形與原音電平 | [媒體 intake](#媒體-intake) · [Proxy GPU](#proxy-的-gpu-路徑) · [原音電平](#原音電平取樣) |
| 交付、編碼規格與匯出佇列 | [交付](#交付) · [§6 匯出佇列](#6-匯出佇列) |
| mpv、macOS、封裝與排查 | [§5 mpv 與 macOS](#5-mpv-嵌入整合windows) · [§7 打包](#7-打包與發布) · [§8 排查](#8-排查) |

## 1. 系統總覽

Renderer 經 `contextBridge` 呼叫 `electron/main.js`（模組皆在 `electron/`）：

| 領域 | 模組 |
|---|---|
| 授權、檔案與設定 | `file-authority.js`、`ipc-guards.js`、`project-file-authority-engine.js`、`file-commit-coordinator.js`、`file-content-evidence.js`、`native-file-dialog.js`、`directory-output.js`、`style-directory-import.js`、`screenshot-output.js`、`settings-file.js`、`project-draft-store.js`、`local-resource.js` |
| 探測、intake 與波形 | `mother-source-evidence.js`、`media-probe.js`、`media-source-clock.js`、`media-intake-runtime.js`、`source-waveform-{task,worker}.js`、`continuous-source-waveform.js`、`continuous-waveform-cache.js`、`waveform-display-peaks.js`、`clip-{frame,audio}-cache.js` |
| 音訊、語音與辨識 | `native-audio-meter.js`、`audio-normalization-runtime.js`、`audio-effect-cache.js`、`vocal-waveform-runtime.js`、`speech-audio-{reader,compressor}.js`、`scene-cut-runtime.js`、`{frame,screen}-text-runtime.js`、`local-{screen-text-engine,vision-gpu}.js`、`vision-opencv-ops.js`、`hybrid-cloud-ocr.js`、`paddle-server-models.js`、`card-vision/` |
| 視窗、mpv 與交付 | `mpv-{host,window-region,audio-mix}.js`、`compare-window.js`、`macos-menu.js`、`delivery-{consent,runner,verification,space}.js`、`export-{plan,queue,watchdog,lease,artifact}.js`、`ffmpeg-execution-engine.js`、`queue-store.js`、`owned-output-handle.js`、`process-monitor.js`、`diagnostic-log.js` |

操作見[使用說明](使用說明.md)，renderer 資料流見[技術架構](技術架構說明.md)，指令與發版見[開發與驗證](開發與驗證.md)。

## 2. 安全與檔案能力

強制 `contextIsolation:true`、`nodeIntegration:false`、`webSecurity:true`；main 依 sender、實體路徑與授權重核，renderer 字串不具提權效力。

- **拖放與本機 URL**。經 `webUtils.getPathForFile()` 取路徑；媒體走 `fs:authorizeDroppedFile`，專案走 `project:openDroppedFile` 由 main 讀可信 bytes；樣式目錄拒 symlink／junction。`subtool-local:` 隨機 token 每次核 `canExposeFileURL()` 與 Range；`protectApplicationWindow()` 鎖定視窗 HTML，外連交系統瀏覽器。[測試](../tests/localResourceSecurity.test.js)
- **專案與並行寫檔**。開檔與重連同 handle 讀可信 bytes；目錄繼承選檔父資格且逐層禁改向（Win 展開 8.3 短名核 `dev/ino`）。`file-commit-coordinator.js` 依父目錄＋檔名排隊，以 `wx`/`wx+` 寫暫存並 `sync/close` 驗完整 bytes／SHA-256 後同目錄 rename（sync 失敗不發布）。[可信專案](../tests/trustedProjectIntake.test.js) · [跨寫測試](../tests/directoryOutputCrossWriter.test.js)
- **設定與密文**。`settings.json`／`key.json` 採暫存發布，損毀備份 `.corrupt-*`。`screen-text-settings.json` 與 `speech-credentials.json` 以 `safeStorage` 存密文，明文不進 argv／快取／renderer。

## 3. Preload／IPC 介面

一般用 `invoke`，單向通知用 `send`，不洩漏 Electron event。

- **主頁（[preload.js](../electron/preload.js)）**。暴露 `window.subtool`（`isDesktop`、`platform`、`status`、專案／字幕／目錄讀寫、`fileURL`、`cacheInfo`、`cancelCloseApp`）與 `getFilePath()`；`window.subtool.mpv` 的 `seek`/`present` 一律接來源秒數，`play({waitForReady:true})` 回 `{ready, sourceTime}`，`mute` 等 ACK。

### 主頁面：媒體、音訊與交付

| 類別 | 核心介面 |
|---|---|
| 媒體與波形 | `probe`、`mediaSourceKey`、`ingest`／`streamIngest`、`prepareSourceWaveform`、`releaseStream` |
| 聲道與效果 | `audioSourceFingerprint`、`vocalWaveFingerprint`、`normalizeAudio`／`analyzeAudioLoudness`、`audioEffectPeaks`、`releaseAudioEffect` |
| 語音與畫面辨識 | `speechAudioRead`／`Cancel`、`speech:cloud-request`（main 驗 HTTPS 帶密文）；`planScreenText`、`recognizeScreenText`、`recognizeFrameText`／`cancelFrameText` |
| 交付 | `beginDeliveryTargetRequest` → `prepareDeliveryTargets` → `exportVideo` → `finishDeliveryTargetRequest`、`stopExport(jobId)`、`cancelMediaIntake` |

- **獨立視窗**。佇列（[queue-preload.js](../electron/queue-preload.js)）暴露 `window.queueAPI`（`exactFrameRate` 為 `sendSync` 快取 64 筆）；比較（[compare-preload.js](../electron/compare-preload.js)）僅留最新快照；佇列確認（[queue-confirmation.js](../electron/queue-confirmation.js)）為獨立 sandbox 視窗，完成後 main 重核原條件。

## 4. ffmpeg／ffprobe 整合

正式包限用內建執行檔：Windows 放 `electron/ffmpeg/`（光碟工具用 `native:prepare:disc`），macOS arm64 放 `electron/ffmpeg/darwin-arm64/`（`native:prepare:mac`）。[執行引擎](../electron/ffmpeg-execution-engine.js) · [檢查腳本](../scripts/release/verify-native-binaries.js)。`media-probe.js` 並行上限 2，取消與逾時須等 native `close`。

### 媒體 intake

- **排程與串流**。綁 sender、`sessionId`、`requestId`；`ingest({queue:true})` 排隊，`streamIngest` 取代同 sender 任務。[競態測試](../tests/mediaIntakeRace.test.js)。無 mpv 時單支 FFmpeg 同步產成長 Proxy、48 kHz mono FLAC MIX 與獨立聲道，Range 租約隨換專案收回；`≥8` 分鐘背景 Proxy 按 120s 分段續算並皆帶 `-write_tmcd 0`。[時序回歸](../tests/mediaIntakeSourceTiming.test.js) · [跨機回歸](../tests/mediaIntakePortableCacheNative.test.js)
- **連續波形與檢查點**。main 管 FFmpeg 背壓送 worker 寫 4000 Hz mono 16-bit（40 點取 100 Hz 峰值，`waveform-display-peaks.js` 採對齊 `Int16Array` 快徑）；`partial.wav`＋`checkpoint.json` 續算驗前綴 SHA 並往前 3s 重解比對末 1s PCM，完成驗全文 SHA 發布 `wave.wav`。[解碼](../electron/continuous-source-waveform.js) · [快取](../electron/continuous-waveform-cache.js)
- **來源證據與清理**。母素材旁 `.subtool_Cache` 支援 `source-v3`（本機）、`source-v4-shared-file`（NAS 共享身分）與 `source-v3-sha256`（全文雜湊）。`cacheClearAll(src)` 保護活躍讀者／writer，先同根隔離核身再刪（上限 20,000 項）。[共享測試](../tests/mediaIntakeSharedFileEvidence.test.js) · [清理測試](../tests/mediaIntakeCacheInfo.test.js)
- **固定幀、反向音訊與響度**。`clip-cache-artifact.js` 以 `wx+` 發布（PNG 上限 1 GiB）；`audio-normalization-runtime.js` 依母 stream 量測，靜音 `≤ -70 dB` 留原音，True Peak 雙遍必用有效 `measured_*`。Windows 子行程皆設 `windowsHide:true`。

### 原音電平取樣

快取接管前由 `native-audio-meter.js` 唯讀解碼 48 kHz Float32（50 ms 求峰、renderer 每 100 ms 單飛輪詢），上限 128 聲道／每源 32 區間；換源、接管或 1s 無輪詢即停。[測試](../tests/nativeAudioMeterPlayback.test.js)。人聲波形由 `vocal-waveform-runtime.js` 讀母檔每段 ≤36s 44.1 kHz 立體聲。

### 交付

`delivery-runner.js` 核權限、空間（`delivery-space.js`）與覆寫同意收據（[測試](../tests/deliveryConsent.test.js)），由 `export-plan.js` 編譯 argv。

- **原子提交與復原**。`output-leases/<hash>.lock/owner.json` 鎖定輸出路徑；`wx` 建空 stage；編碼後由 `delivery-verification.js` 驗容器、片長、codec、畫格數與 WAV PCM，重核未取消才同目錄 rename 並釋鎖。異常重啟須核 PID 與 stage 身分才清私有半成品，證據不足保留現場。
- **解碼與硬編原則**。正式交付、相容 Proxy、切鏡與 OCR 皆用多核 CPU 解碼（禁 `-hwaccel auto` 避 Windows DXVA2／D3D11VA 凍幀）；僅 NVIDIA SDR Proxy 用顯式 CUDA 全管線。

#### Proxy 的 GPU 路徑

依 `shared/performance-profile.cjs` 建參數：平衡 `720p / 2000k / GOP 2`（`720p-2000k-fast-v4`），低配備 `480p / 1000k / GOP 4`（`480p-1000k-fast-v5`，限 `≤2` 執行緒與 `BELOW_NORMAL` 優先權）。SDR 8-bit 4:2:0／HEVC Main10 走 CUDA 解縮 → NVENC；其他 SDR YUV CPU 解 → CUDA 縮 → NVENC；其餘走相容色彩與硬編並逐級回退 `libx264`（背景試編碼確認真畫格）。[測試](../tests/proxyGpuNative.test.js)

#### 廣播、航空與光碟封裝規格

| 格式 | 核心規格 |
|---|---|
| MOD-FHD | CPU `libx264` 1920×1080 29.97 TFF High@4.1 7280k CBR（GOP ≤32、1 slice、AUD/HRD），TS 7980k（PID 4131/4130/1280），AAC-LC Stereo 48k 256k ADTS（無平衡自動 −18 LUFS／−12 dBTP）。[驗收](../scripts/acceptance/verify-mod-fhd.js) |
| XDCAM HD 50 NTSC | MXF OP1a 1920×1080 1:1 MPEG-2 4:2:2（`yuv422p`）50M CBR BT.709，29.97p／29.97i TFF／23.976p；48 kHz 24-bit PCM 離散單聲道（≤16 ch）。 |
| 航空 MPG | 188B MPEG-TS `.mpg`（PMT `0x3f`、V/PCR `0x30`、A `0x31`、EOS/EOST）。**exW**：640×360 1:1 29.97p 500k/2M VBR、AAC 64k、音訊提前 0.35s。**DMPES 1.5M/4M**：720×480 32:27 29.97p CBR 1.5M/4M、AAC 128k、音訊提前 0.1s。[封裝器](../electron/airline-transport.js) · [測試](../tests/airlineAudioClock.test.js) |
| DVD／BD ISO | **DVD**：MPEG-2 720×480 TFF 29.97、`dvdauthor`＋`mkisofs` UDF 1.02。**BD**：AVC 1080p/i、`tsMuxeR` UDF 2.50。無選單首播 title 1，Win 短 junction 處理長路徑並驗 UDF CRC。[工具清單](../electron/disc-tools.json) · [測試](../tests/discAuthoring.test.js) |

## 5. mpv 嵌入整合（Windows）

- **Windows mpv**。`electron/mpv/` 放 `mpv.exe` 與 `d3dcompiler_43.dll`；每次 launch 獨立 pipe／log／ASS，等 `playback-restart` 與有限 `time-pos` 才 ready；`mpv:present` 單飛並附 `subtitleTarget` 補償暫停字幕；`setNativeViewport()` 依 computed rect 裁切遮擋，透明 guide 維持滑鼠穿透。[回歸](../tests/mpvSourceTransition.test.js) · [截圖測試](../tests/screenshotOutput.test.js)
- **macOS Apple Silicon**。`dist:mac:test` 產 ad-hoc 測試包、`dist:mac` 產 Developer ID 公證包，由 `release:verify-mac` 驗證。`electron/macos-menu.js` 與 `before-quit`（Dock 結束）統一觸發未存檔專案與進行中佇列保護（取消經 `app:cancelClose` 重設退出旗標）；`export-watchdog` Unix socket 限 `≤96` bytes 且正規化 `/var` symlink；預覽採 HTML／WebCodecs（`mpv.detect()` 回不支援），DVD／BD ISO 與航空 DMPES 限 Windows。

## 6. 匯出佇列

`export-queue.js` 狀態為 `queued → running → done/failed`（停止先 `stopping`）。記憶體 `activeRunnerOutputs` 與磁碟 lease 雙重保證同路徑排他寫入，工作凍結完整 payload／ASS／audioPlan。重試由 main 核回原目錄或覆寫授權；`queue-store.js` 分存 live state、終態 journal 與 `history.json`（損毀備份 `.corrupt-<uuid>`）。[復原測試](../tests/exportQueueRecovery.test.js) · [交易測試](../tests/exportQueueTransaction.test.js)

## 7. 打包與發布

[package.json](../package.json) 確保 `shared/`、watchdog／lease／artifact 與離線 WebGPU ONNX／WASM runtime 位於 `asarUnpack`；`extraResources` 含字型、`frame-ocr/` 與 `resources/card-vision/`（含授權聲明，[生成器](../scripts/release/card-vision-notices.js)）。NSIS 為 `perMachine`，發版步驟見[開發與驗證 §2](開發與驗證.md#2-建置與發版流程)。

## 8. 排查

先收問題時碼、來源、job／session／request、main log 與 console（診斷腳本見[開發 §5](開發與驗證.md#5-問題回報與診斷工具)）：

| 現象 | 排查重點 |
|---|---|
| 啟動或原生工具失敗 | 查 `status()`、`mpv.detect()`、ASAR／unpacked 與 `shared/` 封裝 |
| 畫面文字辨識異常 | 查 `resources/card-vision`、金鑰就緒狀態與連續 checkpoint（禁印金鑰） |
| 波形重算、NAS 慢或唯讀缺件 | 核來源證據、`checkpoint.json`、PCM SHA、續算 overlap 與寫入權限 |
| 換專案殘留 Proxy 或黑屏 | 查 session／request 取消、`INGEST_SUPERSEDED`、Range lease 與實際 presenter |
| 逐格不動、疊音或疊層異常 | 查來源格區間、pending、mute ACK、guide 穿透與三路樣式（[FPS 排查](FPS_時碼一致性.md)） |
| 殘留 `.tmp`／stage 或無法重試 | 查 `owner.json`、PID／pipe 與 journal；身分不明保留現場，改名重送 |
| Win NAS 選檔卡死或效能異常 | `native-file-dialog.js` 以獨立子行程隔離 COM STA；`Shift+Esc` 查逐 PID CPU／GPU／FFmpeg 倍速 |
