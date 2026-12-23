# SUB Tool Electron 維護手冊

主行程與原生工具維護參考；完整方法簽名見各視窗 preload。

| 問題 | 入口 |
|---|---|
| 開檔、存檔、授權、本機 URL | [§2 安全與檔案能力](#2-安全與檔案能力) |
| IPC 通道與 sender 限制 | [§3 Preload／IPC](#3-preloadipc-介面) |
| Proxy、NAS 快取、聲道、波形與音量表 | [媒體 intake](#媒體-intake) · [Proxy GPU](#proxy-的-gpu-路徑) · [原音電平](#原音電平取樣) |
| 交付規格、封裝、佇列與重試 | [交付](#交付) · [§6 匯出佇列](#6-匯出佇列) |
| mpv、macOS 與故障排查 | [§5 mpv](#5-mpv-嵌入整合windows) · [§8 排查](#8-排查) |

## 1. 系統總覽

Renderer 透過 `contextBridge` 呼叫 `electron/main.js`，核心模組分工如下（均在 `electron/`）：

| 領域 | 模組 |
|---|---|
| 授權與檔案提交 | `file-authority.js`、`ipc-guards.js`、`project-file-authority-engine.js`、`file-commit-coordinator.js`、`file-content-evidence.js`、`native-file-dialog.js` |
| 輸出、設定與本機資源 | `directory-output.js`、`style-directory-import.js`、`screenshot-output.js`、`settings-file.js`、`project-draft-store.js`、`local-resource.js` |
| 探測、來源與波形 | `mother-source-evidence.js`、`media-probe.js`、`media-source-clock.js`、`media-intake-runtime.js`、`source-waveform-{task,worker}.js`、`continuous-source-waveform.js`、`continuous-waveform-cache.js`、`clip-{frame,audio}-cache.js` |
| 音訊與語音 | `native-audio-meter.js`、`audio-normalization-runtime.js`、`audio-effect-cache.js`、`vocal-waveform-runtime.js`、`speech-audio-{reader,compressor}.js` |
| 切鏡與畫面辨識 | `scene-cut-runtime.js`、`frame-text-runtime.js`、`screen-text-runtime.js`、`local-screen-text-engine.js`、`local-vision-gpu.js`、`vision-opencv-ops.js`、`hybrid-cloud-ocr.js`、`paddle-server-models.js`、`card-vision/` |
| 視窗、選單與 mpv | `mpv-host.js`、`mpv-window-region.js`、`mpv-audio-mix.js`、`compare-window.js`、`macos-menu.js` |
| 交付與監控 | `delivery-consent.js`、`delivery-runner.js`、`delivery-verification.js`、`delivery-space.js`、`export-{plan,queue,watchdog,lease,artifact}.js`、`ffmpeg-execution-engine.js`、`queue-store.js`、`owned-output-handle.js`、`process-monitor.js`、`diagnostic-log.js` |

操作見[使用說明](使用說明.md)，renderer 資料流見[技術架構](技術架構說明.md)，建置與發版見[開發與驗證](開發與驗證.md)。

## 2. 安全與檔案能力

強制 `contextIsolation:true`、`nodeIntegration:false`、`webSecurity:true`；main 依真實 sender、路徑與既有授權重核，renderer 字串不得自增權限。

- **拖放**。經 `webUtils.getPathForFile()` 取路徑：媒體走 `fs:authorizeDroppedFile`，`.subtool`／`.json` 走 `project:openDroppedFile` 由 main 讀可信內容。樣式目錄僅讀根內一般 JSON（拒 symlink／junction）；字幕與 XLSX 批次走 `directory-output.js`。
- **本機資源與導覽**。`subtool-local:` 隨機 token 每次核 `canExposeFileURL()`、一般檔與 Range；WebAudio／canvas 讀取先設匿名 CORS（`setMediaElementSource()`）。`protectApplicationWindow()` 鎖各視窗 HTML（`--dev` 限指定 origin），外連交系統瀏覽器。[協定測試](../tests/localResourceSecurity.test.js)

### 專案與並行寫檔

| 階段 | 規則 |
|---|---|
| 開啟與重連 | 原生選檔、拖放、最近清單與 OS 開檔皆以 main 同 handle 讀得之可信 bytes 為準；重連限同名一般檔並逐層核根身分；缺檔或暫時 I/O 失敗保留最近紀錄。 |
| 目錄與實體項 | 沿用選檔父目錄資格，根下逐層禁改向、子根失效不回退祖先；Windows native realpath 展開 8.3 短名再核 `dev/ino`。 |
| 協調與發布 | `file-commit-coordinator.js` 依實體父目錄＋檔名排隊。專案 `wx`、目錄輸出 `wx+` 寫暫存並 `sync/close`、驗完整 bytes 後同目錄 rename（SMB 關檔改時間戳須驗同檔、長度與 SHA-256）；sync 失敗不發布，硬連結採替換目錄項。[可信專案](../tests/trustedProjectIntake.test.js) · [跨工作寫入](../tests/directoryOutputCrossWriter.test.js) |

*邊界*：`realpath/lstat`、open、rename 分屬不同 syscall，無法阻擋外部程序在最終核對後換檔。

### 設定檔持久化

| 設定檔 | 機制與密文邊界 |
|---|---|
| `settings.json`、`key.json` | `settings-file.js` 寫相鄰暫存驗身發布；損毀先備份 `.corrupt-*`（無法備份則拒覆寫）；最近清單讀失敗不以空陣列回寫。[隔離設定](開發與驗證.md#3-真機驗證cdp) |
| `screen-text-settings.json` | `encryptedKeys` 存 `safeStorage` 密文（無密文才回退 `OPENAI_API_KEY`／`GEMINI_API_KEY`／`GOOGLE_API_KEY`），明文只經 stdin 傳入核心不進 argv／快取；快取在 `card-vision-cache`；`qualityDefaultsVersion` 僅遷移預設模型並保留密文與自訂項。[辨識設定](使用說明.md#辨識畫面文字) |
| `speech-credentials.json` | 獨立存語音密文；舊 `localStorage` 金鑰確認遷移可讀後才刪除，renderer 僅見就緒狀態。 |

## 3. Preload／IPC 介面

完整欄位查對應 preload；一般用 `invoke`，無回覆用 `send`，事件包裝不洩漏 Electron event。

- **主頁（[preload.js](../electron/preload.js)）**。暴露 `window.subtool`（`isDesktop`、`platform` 沙盒防護存取、`status`、`openProject`／`saveProject`／`writeProject`、`importSub`／`exportSub`／`exportDirectory`、`fileURL`、`cacheInfo` 等）；`getFilePath()` 封裝 `webUtils`；`openCompareWindow`／`syncCompareWindow` 走 `send`。
- **mpv 介面**。`window.subtool.mpv` 的 `seek`/`present` 一律接**來源秒數**（`present` 含 exact／waitForFrame／tolerance／格區間）；`play({waitForReady:true})` 回同源 `{ready, sourceTime}`；`mute` 等 ACK；`onEvent` 替換舊 listener。

### 主頁面：媒體、音訊與交付

| 類別 | 關鍵介面與契約 |
|---|---|
| 媒體與串流 | `probe`、`mediaSourceKey`、`ingest`／`streamIngest`（含 sessionId／requestId）、`prepareSourceWaveform`（`sourceWaveformContinuous`）、`releaseStream`（限同 sender）。 |
| 聲道與效果 | `audioSourceFingerprint`、`vocalWaveFingerprint`、`normalizeAudio`／`analyzeAudioLoudness`（帶 requestId）、`audioEffectPeaks`、`releaseAudioEffect`。 |
| 語音與畫面辨識 | `speechAudioRead`（16 kHz mono）／`speechAudioCancel`、`speech:cloud-request`（main 驗 HTTPS 並帶密文，取消／導覽即斷）；`planScreenText`、`recognizeScreenText`（保留前段由 stdin 索取連續 checkpoint）；`recognizeFrameText`／`cancelFrameText`（單張遮罩 PNG，退出等 worker 關閉，[模型指令](開發與驗證.md#1-指令)）。 |
| 交付 | `beginDeliveryTargetRequest` → `prepareDeliveryTargets` → `exportVideo` → `finishDeliveryTargetRequest`；`stopExport(jobId)` 僅停該任務，`cancelMediaIntake` 管媒體取消。 |

### 獨立視窗

| 視窗 | Bridge 與限制 |
|---|---|
| 佇列（[queue-preload.js](../electron/queue-preload.js)） | `window.queueAPI` 僅操作佇列與已許可成品；`exactFrameRate` 為 `sendSync` 純值查詢（preload 快取 64 筆）；`onUpdate` 替換舊 listener。 |
| 比較（[compare-preload.js](../electron/compare-preload.js)） | `onUpdateData`／`sendCommand`；載入期間只留最新快照。 |
| 佇列確認（[queue-confirmation.js](../electron/queue-confirmation.js)） | 中斷／覆寫採獨立 sandbox 視窗（Enter 確認、Esc 取消，每父窗單飛，完成後 main 重核原條件）。 |

## 4. ffmpeg／ffprobe 整合

### 原生工具解析與探測

正式包限用內建執行檔：Windows 放 `electron/ffmpeg/`（光碟工具用 `npm run native:prepare:disc`），macOS arm64 放 `electron/ffmpeg/darwin-arm64/`（`npm run native:prepare:mac`）。[執行引擎](../electron/ffmpeg-execution-engine.js) · [檔案檢查](../scripts/release/verify-native-binaries.js)

`media-probe.js` 並行上限 2（排隊不計入 60s 逾時）；同命令與來源無 AbortSignal 可共用；取消與逾時須等 native `close` 並重核來源。

### 媒體 intake

- **歸屬與排程**。綁 sender、`sessionId`、`requestId`（上限 128 字元）。`ingest({queue:true})` 排隊，`queue:false`／`streamIngest` 取代同 sender 任務；取消單 request 不影響同 session 其他任務；`done:true` 須判 `outcome`。[競態測試](../tests/mediaIntakeRace.test.js)
- **播放、波形與成長串流**。mpv 可直讀母片；無法直讀時單支 FFmpeg 同步產成長 Proxy、48 kHz mono FLAC MIX 與獨立聲道（多聲道 MIX 等權，短尾補零）。成長 Proxy 以 `GET Range: bytes=0-` 連續供播，個別聲道靜音或增益不同時等獨立聲道接管並斷開暫時 MIX。60s 不可播報 `STREAM_READINESS_TIMEOUT`；HTTP Range 與 `streamLeaseId` 綁定根與 sender，釋放或換專案即收回；`INGEST_SUPERSEDED` 核本地撤銷。音訊先保留真實 PTS 再對齊影片原點。[來源時鐘](../electron/media-source-clock.js) · [時序回歸](../tests/mediaIntakeSourceTiming.test.js)
- **長片續算與 `-write_tmcd 0`**。≥8 分鐘背景 Proxy 按 120s 分段存 H.264，續算核 SHA-256 與首格 PTS；所有預覽 MP4 與合併皆帶 `-write_tmcd 0` 避免長片相機時碼表溢位。[跨機回歸](../tests/mediaIntakePortableCacheNative.test.js)

| 波形階段 | 契約（[解碼](../electron/continuous-source-waveform.js) · [快取](../electron/continuous-waveform-cache.js)） |
|---|---|
| 解碼與檢查點 | main 管 FFmpeg 背壓送 worker 寫 NAS；4000 Hz mono 16-bit（`round(duration * 4000)` 樣本，40 點取 100 Hz 峰值）。`partial.wav`＋`checkpoint.json` 前 4 段每 5s（總長 ≥120s 者自 20s 起每 30s，短片全程每 5s）；rename 遇 `EPERM/EACCES/EBUSY` 重試 5 次（25/50/100/200 ms）。 |
| 續算與發布 | 驗前綴 SHA 後往前 3s 整秒重解比對末 1s PCM（不符回起點比全文 1 次）；關閉 writer 驗完整 PCM SHA-256 與總樣本數後發布 `wave.wav`。 |

| 快取來源證據 | 適用與限制（位置：母素材旁 `.subtool_Cache`，隔離驗收設 `allowSidecarCache:false`） |
|---|---|
| `source-v3` | 本機路徑＋stat＋前中尾取樣，偵測同機換檔。 |
| `source-v4-shared-file` | NAS 同一檔案（UNC server／share、檔名、size、inode、奈秒時間與取樣，不含本機 dev／掛載點）。 |
| `source-v3-sha256` | 全文雜湊，用於跨機複製檔與無可靠共享身分之重用（`generation-*/cache-meta.json` 為提交點，損毀只補缺件）。[共享測試](../tests/mediaIntakeSharedFileEvidence.test.js) |

- **查詢與清理**。`cacheInfo` 標 `verified:false`；`cacheClearAll(src)` 保留活躍讀者／writer（遇忙回 `incomplete:true`），先同根隔離核身再刪，上限 20,000 項／2,048 目錄／48 層，依 `dev/ino` 核銷登記。[清理測試](../tests/mediaIntakeCacheInfo.test.js)

### 固定畫面、進度、響度與取樣

- **固定畫面與反向音訊**。`clip-cache-artifact.js` 以 `wx+` 寫世代並驗完才發布 `ready`；PNG 核區塊／CRC／解壓上限 1 GiB。[PNG 測試](../tests/clipFrameCache.test.js) · [反向測試](../tests/clipAudioCache.test.js)
- **進度與退出**。Windows 子程序一律 `windowsHide:true`；log 用 `wx` 獨立建立；分母未知回 `pct:null`。退出先封准入，等所有原生程序與清理收尾才刪 `subtool_cache-*`。
- **響度與效果快取**。`audio-normalization-runtime.js`／`audio-effect-cache.js` 依母檔／stream 存量測與預聽；`input_i=-inf` 看實測峰值（`≤ -70 dB` 留原音），普通 Peak 走 `alimiter`，True Peak 雙遍必用有效 `measured_*`。

### 原音電平取樣

快取接管前由 `native-audio-meter.js` 唯讀解碼 48 kHz Float32（50 ms 求峰、renderer 每 100 ms 單飛請求），同區間 signed PCM 乘 gain 加總，上限 128 聲道／每源 32 區間；換源、無有效輸入、快取接管或 1s 無輪詢即停。[原音測試](../tests/nativeAudioMeterPlayback.test.js)

- **人聲波形 PCM**。`vocal-waveform-runtime.js` 讀授權母檔每段 ≤36s、44.1 kHz 立體聲 Float32，EOF 補零，逾時 120s（退出 10s 未終止留追蹤回報）。

### 交付

`delivery-runner.js` 鎖 `queued-delivery`，核權限、探 encoder 與母素材後由 `export-plan.js` 編譯 argv。

- **空間與驗證**。`delivery-space.js` 預估磁碟與同碟佇列空間；`delivery-verification.js` 發布前核容器、片長、codec、畫格總數、音軌／聲道與 WAV PCM 長度。
- **時間、幾何與權限**。依絕對交付格網合成（[FPS 契約](FPS_時碼一致性.md)）；ASS family 與 Windows 兩層跳脫見[技術鐵律](技術架構說明.md#0-鐵律invariants)。批次預檢收據核 canonical path、`dev/ino` 與既存在檔 SHA＋實際同意（[覆寫測試](../tests/deliveryConsent.test.js)）。停止先寫 stopped journal 再停 native，Windows watchdog 採 detached 保活。

| 輸出階段 | 門檻與復原 |
|---|---|
| 保留與提交 | `output-leases/<hash>.lock/owner.json` 記 jobId／token／PID／pipe／outPath／stage；`wx` 建空 stage；編碼與驗證過後重核取消與完整內容同目錄 rename，提交與釋鎖皆成功才 `done`。 |
| 失敗與復原 | 等 writer close 只清可證私有檔；peer 失聯須核兩 PID 已結束與 stage 身分，證據不足或清理失敗保留現場；共用鎖保護同使用者、同 appData 實體視圖。 |

### Encoder

正式交付、相容 Proxy、切鏡與 OCR 一律採多核 CPU 解碼（禁 `-hwaccel auto`，避開 Windows DXVA2／D3D11VA／D3D12VA 於 >32 slice H.264 靜默凍幀）再交硬體編碼；僅 NVIDIA SDR Proxy 採顯式 CUDA 全 GPU 管線。

#### Proxy 的 GPU 路徑

`previewPipelineCandidates()` 與 `buildIngestArgs()` 依 probe、encoder 與 `shared/performance-profile.cjs` 建參數：平衡模式為 `720p / 2000k / max 3000k / GOP 2`（`720p-2000k-fast-v4`）；低配備模式降為 `480p / 1000k / max 1500k / GOP 4`（`480p-1000k-fast-v5`），限背景執行緒 `≤2` 並降為 `BELOW_NORMAL` 優先權（舊快取相容白名單保留 `720p-4000k-fast-v3`、`v2` 與 `480p-1000k-fast-v1`）。

| 來源類型 | 管線 |
|---|---|
| SDR H.264／HEVC 8-bit 4:2:0 或 HEVC Main10 10-bit（無旋轉交錯） | CUDA 解碼＋縮放 → NVENC |
| 其他 SDR YUV（如 ProRes） | CPU 解碼轉 4:2:0 → CUDA 縮放 → NVENC |
| RGB、full-range、HDR、旋轉／交錯，或 QSV／AMF／VideoToolbox／CPU | 相容色彩／幾何路徑 → 實際 encoder（失敗逐級回退至 `libx264`） |

背景試編碼確認真畫格才啟用硬編；失敗須等舊 writer close 再以新 generation 回退。[GPU 回歸](../tests/proxyGpuNative.test.js)

#### 廣播、航空與光碟封裝規格

| 格式 | 核心編碼與封裝參數 |
|---|---|
| **MOD-FHD** | CPU `libx264` 1920×1080 29.97 TFF／MBAFF High@4.1 7280 kbps CBR（GOP ≤32、2 B、4 refs、CABAC、1 slice、AUD/HRD、1s VBV，隔行 `bwdif`）。TS 7980 kbps（PID Video/PCR 4131、Audio 4130、PMT 1280，PAT/PMT 100 ms、PCR 40 ms）。AAC-LC Stereo 48 kHz 256 kbps ADTS（關 PNS、MPEG-2 ADTS ID；無專案平衡時套 −18 LUFS／−12 dBTP）。[驗收腳本](../scripts/acceptance/verify-mod-fhd.js) |
| **XDCAM HD 50 NTSC** | MXF OP1a 1920×1080（SAR 1:1）MPEG-2 4:2:2（`yuv422p`/`422P@HL`）50 Mbps CBR BT.709，支援 29.97p、29.97i TFF（`+ildct+ilme -alternate_scan 1 -top 1`）、23.976p；音訊 48 kHz 24-bit PCM 離散單聲道（≤16 ch）。 |
| **航空 MPG** | 188-byte MPEG-TS `.mpg`（Program 1、PMT 0x3f、Video/PCR 0x30、Audio 0x31、video TB ≤512B、PCR 50 ms、PAT/PMT 90 ms；關 deblocking／WP／B-pyramid、末 PES 加 EOS/EOST；48 kHz AAC 每 1024 samples 增 1920 個 90 kHz ticks）。**exW**：640×360 1:1 29.97p VBR 500／max 2000k（VBV 125000B、GOP 15、AFD 10、關 HRD、AAC 64k、音訊提前 0.35s、TS ≤2.5M）。**DMPES 1.5M／4M**：720×480 SAR 32:27 29.97p CBR 1500k／4000k（VBV 130124／347124B、HRD CBR、AAC 128k、音訊提前 0.1s、TS 1855594／4600000 bps）。[封裝器](../electron/airline-transport.js) · [時鐘測試](../tests/airlineAudioClock.test.js) |
| **DVD／BD ISO** | **DVD**：MPEG-2 720×480 TFF 29.97、`dvdauthor`＋`mkisofs` UDF 1.02（標籤 DVD）。**BD**：AVC High@4.1 1080p（23.976/24）或 1080i（25/29.97）、`tsMuxeR` UDF 2.50（標籤 BD）。`disc-encoding.js` 扣 AC-3、64 MiB 導覽與 8% 預留；無選單首播 title 1；Windows 以 lease 短 junction 處理長路徑（僅解除驗過之連結不刪目標，TEMP 變動或身分不明時保留 lease）並驗 UDF CRC。[工具清單](../electron/disc-tools.json) · [ISO 測試](../tests/discAuthoring.test.js) · [復原測試](../tests/discWatchdog.test.js) |

## 5. mpv 嵌入整合（Windows）

Windows x64 於 `electron/mpv/` 放 `mpv.exe` 與 `d3dcompiler_43.dll`；每次 launch 獨立 pipe／log／ASS，以 idle／pause 啟動並等 `playback-restart` 與有限 `time-pos` 才 ready。

- **呈現與時鐘**。每次 loadfile 建獨立 session；`mpv:present` 單飛；暫停時 `subtitleTarget` 讓 host 依實際來源 PTS 補償字幕延遲。介面一律傳來源秒數（原點換算見 [FPS 契約](FPS_時碼一致性.md)）。[換源回歸](../tests/mpvSourceTransition.test.js)
- **截圖與 Guide**。`withPresentedFrame()` 鎖同格呈現，`screenshot-output.js` 以 `wx` 保留 Shot 編號並 exclusive hardlink 發布（[截圖測試](../tests/screenshotOutput.test.js)）。`setNativeViewport()` 依 computed style 矩形與 page zoom 換算 `setShape()` 裁切遮擋（全遮即 hide）；透明 guide 維持滑鼠穿透，互動歸主 renderer（[CDP 驗收](開發與驗證.md#3-真機驗證cdp)）。
- **macOS（Apple Silicon）**。以 `dist:mac:test` 產出 ad-hoc 簽章本機測試包、以 `dist:mac` 產出 Developer ID 加公證之正式發佈包，並由 `npm run release:verify-mac` 驗收；`electron/macos-menu.js` 接管 `Cmd+Q/Z/C/V/A` 並釋放 `Cmd+H`，`prepare-macos-native-binaries.js` 另行探測 `h264_videotoolbox` 與 `drawtext` 選配能力（若換用無 `libfreetype` 靜態建置則無燒碼濾鏡），`export-watchdog` Unix socket 限 `≤96` bytes 且 `/var` 走 realpath 正規化；預覽採 HTML／WebCodecs（`mpv.detect()` 回不支援），DVD／BD ISO 與 `aac_mf` 航空 DMPES 僅限 Windows。

## 6. 匯出佇列

`export-queue.js` 狀態機為 `queued → running → done/failed`（停止先經 `stopping`）；關主窗仍有任務由監控接手，真正退出等 owner 收尾。[交付計畫與成品階段](技術架構說明.md#交付計畫與成品階段)

| 機制 | 規則 |
|---|---|
| 輸出互斥與快照 | 除磁碟 lease 外，記憶體 `activeRunnerOutputs` 在 `runJob`/`finally` 完全收尾前阻擋同輸出路徑之 `addJob`/`retryJob`/`processQueue`（消弭終態／移除與清理間競態）。工作凍結 payload、ASS、audioPlan 與覆寫證據，歷史不猜測目前配線。 |
| 重試 | `retryWithOutputDirectory` 由 main 選回原實體目錄核對 job／attempt／權限；缺目的證據走 `retryWithOutputConfirmation`；新授權不補舊 lease stage 身分。 |
| 重啟與持久化 | 先核 PID、journal 與 lease 才清可證私有半成品；`queue-store.js` 分存 live state、終態 journal 與 `history.json`（僅 `ENOENT` 視未建，損毀備份 `.corrupt-<uuid>`）。[復原測試](../tests/exportQueueRecovery.test.js) · [交易測試](../tests/exportQueueTransaction.test.js) |

## 7. 打包與發布

核對 [package.json](../package.json) 的 `files`、`asarUnpack` 與 `extraResources`：`shared/`、獨立 watchdog／lease／artifact 與離線 WebGPU ONNX／WASM runtime（`ort.webgpu.min.js`、`ort-wasm-simd-threaded*.{mjs,wasm}`、`gpu-vision-host.html`、`vision-opencv-ops.js`）須在 ASAR 外可讀；`extraResources` 含字型、`frame-ocr/`（PaddleOCR＋Tesseract 模型與授權）與 `resources/card-vision/`（各平台 Rust 核心加 `THIRD_PARTY_NOTICES.txt` 與 `RUST_STANDARD_LIBRARY_NOTICES.html`，[授權生成器](../scripts/release/card-vision-notices.js)）。NSIS 為 `perMachine`，禁在 repo 根跑 `asar extract-file`。完整發版流程見[開發與驗證 §2](開發與驗證.md#2-建置與發版流程)。

## 8. 排查

先收問題時碼、來源、job／session／request、main log 與 console，以實際內容判讀（工具用法見[問題回報](開發與驗證.md#5-問題回報)）。

| 現象 | 排查重點 |
|---|---|
| 啟動或原生工具失敗 | 查 `status()`、`mpv.detect()`、ASAR／unpacked 與 `shared/` 封裝完整性。 |
| 畫面文字辨識異常 | 查 `resources/card-vision` 執行檔、金鑰就緒狀態與連續 checkpoint（禁印金鑰），品質對照原畫格。 |
| 波形重算或缺單聲道 | 核配方、stream／channel、`checkpoint.json` 與 PCM SHA、續算 overlap、duration 與來源證據。 |
| NAS 慢或唯讀缺件 | 查 `sourceContent.format`、receipt、背壓、暫時 I/O 錯誤與唯讀寫入權限。 |
| 換專案殘留 Proxy 或黑屏 | 查 session／request 取消、`INGEST_SUPERSEDED`、writer close、Range lease 與實際 presenter。 |
| 逐格不動、疊音或疊層異常 | 查來源格區間、pending、mute ACK 與 guide 穿透（[FPS 排查](FPS_時碼一致性.md)）；字幕查三路鐵律與字型 family。 |
| 殘留 `.tmp`、stage 或無法重試 | 查關檔後快照與 SHA、`owner.json`、PID／pipe 與 journal；身分不明保留現場，可改名重送（[匯出序列](使用說明.md#匯出序列)）。 |
| Windows NAS 選檔卡死 | `native-file-dialog.js` 以獨立短子行程（`--subtool-native-file-dialog`）隔離 COM STA，取消即釋放主窗。 |
| 硬體效率與無反應 | `Shift+Esc`（`process-monitor.js`）查逐 PID CPU、GPUEngine、顯存與 FFmpeg `speedX`；資源異常查 token／Range／CORS／sender（輸入走 `promptModal()`）。 |
