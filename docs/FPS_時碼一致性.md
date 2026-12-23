# FPS／時碼一致性

修改時碼、seek、逐格、倒帶、播放點或 presenter 前必讀 §2；查程式用 `git grep -n FPS-SYNC -- src`。定位成功一律以[呈現生命週期](#3-呈現生命週期)的實際畫格與聲音證據為準。

## 1. 時間域名詞

| 名詞 | 定義 |
|---|---|
| 牆鐘／時碼 | 牆鐘為真實秒數；`HH:MM:SS:FF` 標記影格（DF 用分號）。29.97 NDF 每小時差牆鐘約 3.6 秒；DF 僅跳號不丟格。 |
| 時間軸／來源／播放器 | 字幕、片段、備註與交付用時間軸秒數；來源自母片 0 秒起；播放器容器秒數依來源偏移。 |
| 格網／目標／呈現位置 | 第 N 格為 `N / exactFps`。目標可先投影 UI；呈現位置須由可見 presenter 真畫格證實。 |

## 2. 八條不變量

### I1. FPS 來自實測，不依檔名

桌面讀 ffprobe `info.video.fps`，網頁量畫格 timestamp。`state.js` `FPS_SET`／`snapFps()` 支援 23.976、24、25、29.97、30；交付格率見 `shared/delivery-frame-rate.cjs`。首支素材可初始化新專案格網（手動選過或重連即撤銷資格，背景 probe 必核 revision）。NTSC 採有理數 `24000/1001`、`30000/1001`、`60000/1001`，`getExactFps()` 容差鎖 `0.01`（小於 `0.024` 避免 24 誤判為 23.976）。

### I2. 時間軸轉時碼只有 encoreParts()

播放器、列表、時間尺與監看 TC 一律經 `encoreParts()`／`secToEncore()`。唯一例外為 `queue.html` 片長，依凍結 duration／fps 與 preload 精確格率轉 NDF（涵蓋 6 小時 NTSC）。

### I3. 影格格網只有 snapTimeToFrame()

| 寫入點 | 規則 |
|---|---|
| 定位、暫停、拖曳、逐格 | 統一走 `snapTimeToFrame()`；DF 僅影響標籤 |
| 字幕建立／載入／改 FPS | `snapCueToFrames()` 正規化（正片長至少 1 格）後進 History／存檔；保留 `timed:false` |
| 單格 OCR | 凍結叫出播放點，加 2 秒再吸附格網 |
| 批次時長與 FPS 轉換 | 時長下限向上、鄰句上限向下；FPS 轉換乘 `getExactFps(from) / getExactFps(to)` 再吸附 |
| ASS | `secToASS()` 用原秒數轉百分秒；自產 metadata 存精確 frame（[字幕樣式](技術架構說明.md#字幕樣式)） |

### I4. 靜止讀數同源於 Media.displayTime()

#### UI 權威與實際呈現

`Media.displayTime()` 為播放器、seek bar、播放點、備註與監看 TC 的唯一讀數。暫停取 transport 權威值，播放取映回時間軸的時鐘；`tcCur` 與 `seekBar` 同 rAF 更新。字幕採半開區間 `[start, end)`，疊層、藍標與時碼共用同次精確整數格；高格率母片落於低格率專案時，mpv 保留共用畫格並依專案格切字幕。截圖與起播須等 `presentedTime()` 或本次完成證據：

| 可見 presenter | 有效完成證據 |
|---|---|
| HTML video | `requestVideoFrameCallback()` 回 `mediaTime`；同格重用須 `seeking === false` 且 `readyState >= 2` |
| mpv 播放／暫停定位 | 播放中為目標 `time-pos` 配 `playback-restart`；暫停為命令 ACK 加目標 `time-pos`（同格主動查） |
| WebCodecs | 全部可見影片與圖片繪完且各影片提供實際來源 timestamp |

- **畫格區間與原點**。依 MP4 edit list／`decode/source-frame-index.js` 計來源區間（倒播為 `(start, end]`）；`shared/media-source-clock.cjs` 統一 FFmpeg／mpv（`timestampOffset`）與 HTML／WebCodecs（`presentationTimestampOffset`）原點。
- **PCM 原點、MOV 延後片長與微秒精度**。`normalizeSourceAudioBuffer()` 依 stream 原點對齊整數 sample，AAC edit／Opus pre-skip 僅消一次；連續波形採 `round(duration * 4000)` 獨立於專案格網（[媒體 intake](Electron_維護手冊.md#媒體-intake)）。MOV 初期低估片長時保留目標待擴大重送。CTS 加 edit offset 後轉整數微秒，半開 Out 取嚴格小於 Out 的最大整數微秒，不固定扣 `1/120`。

### I5. 逐格以 displayTime() 為基準

`stepFrame()`／`nudge()` 算 `(round(displayTime * exactFps) + direction) / exactFps` 交 `Media.seek()`，快按累積目標，舊畫格不倒寫（一般容差 1.5 格、逐格 0.45 格）。時碼欄上下鍵走 `time.js` 依 29.97／59.94 DF 規則跳號。

### I6. 原始播放器時間不可覆寫暫停權威值

`TimelineTransport.observeSourceTime()` 吸收 mpv 暫停時 `<4` 格 `time-pos` 抖動，明顯跳轉吸附後才提交。

### I7. 片段邊界永遠是時間軸時間

offset、切割、跳轉、字幕、備註、辨識結果與交付皆用時間軸秒數（[映射公式](技術架構說明.md#05-時間域外部是時間軸時間播放器是來源時間)）。重連見較長來源僅更新 runtime，實際拉長才改持久 `dur`；固定畫面先 `Seq.toSource()` 再限半開 Out／EOF。

### I8. 監看 TC 與燒入 TC 分工

監看 TC 依 `Media.displayTime()` 與專案 FPS／DF；影片交付依凍結 `timelineStart` 與該列輸出 FPS（僅 29.97／59.94 可用 DF，WAV 無燒碼）。MKV 粗時基距名義格點最多半個來源 tick（上限 0.5 ms）才補償，先於裁切變速並保留 VFR 缺口（`exportCadenceNative.test.js`）。

## 3. 呈現生命週期

1. **定位**：Media 吸附目標並停舊音訊與 clone；`media-presentation-core.js` 至多 1 in-flight 加最新 pending，新請求／reset 撤銷舊者。
2. **呈現**：暫停 presenter、映射來源，等可見畫格滿足 [I4](#i4-靜止讀數同源於-mediadisplaytime) 才提交；裸 ACK 或過期格不成立。
3. **整組起播**：更新作用片段配線，`prepareElements().ready` 等齊全聲道與 overlap voice 後依最新意圖起播並單次 commit（[聲音交接](技術架構說明.md#播放聲音的唯一-owner)）。
4. **跨片段與換源**：tick 與 ended 共用轉場（裁切 1 格必於 Out 轉場）；mpv `end-file` 配對 playlist entry 與 session，失連即停播收尾，倒帶停止回母素材。

## 4. 關鍵 owner

| 模組 | 責任 |
|---|---|
| `time.js`、`shared/delivery-frame-rate.cjs` | 有理數 FPS、DF／NDF、frame snap 與交付格率 |
| `state.js`、`clip-model.js`、`subtitle-model.js` | 格網 revision、片段交易與字幕至少 1 格准入 |
| `sequence-time.js`、`sequence.js`、`electron/mpv-host.js` | 速度／反轉映射與 mpv 暫停 `subtitleTarget` |
| `subtitle-preview-index.js`、`tcparse.js`、`subio.js` | 專案格可視字幕、時碼輸入與 FPS 轉換 |
| `media-presentation-core.js`、`media.js`、`media-playback-runtime.js` | 請求／pending／play 意圖、`displayTime()` 與 presenter 切換 |
| `audio-engine.js`、`audio-placement-playback.js`、`media-player-adapter.js` | 聲道就緒與 commit、overlap voice、來源時鐘 |
| `transport-controller.js`、`timeline-interaction-engine.js`、`media-loader.js` | 逐格／JKL／倒帶、手勢、載入與 listener 資格 |
| `decode/{demux,source-frame-index,player}.js` | CTS 區間索引、多層畫格證據與 Canvas 發布 |
| `timeline-renderer.js`、`delivery-{list,job}.js`、`electron/{main,queue-preload,queue.html,export-plan}.*` | 時間尺同源、佇列精確片長與有理數輸出格率 |

## 5. 排查與驗證

| 症狀 | 優先檢查 |
|---|---|
| 時間尺與播放器差數秒 | 是否繞過 `encoreParts()` 或四捨五入 NTSC |
| 逐格跳 2 格或無反應 | 是否讀浮點原始時間、遭舊請求倒寫或單格容差／畫格證據缺失 |
| seek 後起播見舊畫面或短回音 | 核對播放意圖、`playback-restart` 配對與 native mute ACK |
| 純字幕專案移播放點未更新 | 確認無片仍發統一 playhead invalidation 且消費端只看 `displayTime()` |

核心測試：`time.test.js`、`mediaPresentation{Core,Runtime}.test.js`、`subtitlePreviewIndex.test.js`、`subtitlePlaybackFollow.test.js`、`mpvSubtitleTimingNative.test.js`、`exportCadenceNative.test.js`、`timelineTransport.test.js`、`transportController.test.js`、`{web,desktopAudio}SourceClock.test.js`、`decodedSourceAudioClock*.test.js`、`proxyAudioHandoffEcho.test.js`、`audioElementStartReadiness.test.js`、`continuousSourceWaveformNative.test.js`。真機三片矩陣見[開發與驗證 §4](開發與驗證.md#4-大檔人工驗證清單)。
