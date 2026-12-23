# FPS／時碼一致性

修改時碼、seek、逐格、倒帶、播放點或 presenter 前必讀 §2；查程式用 `git grep -n FPS-SYNC -- src`。定位成功一律以[呈現生命週期](#3-呈現生命週期)的實際畫格與聲音證據為準。

## 1. 時間域名詞

| 名詞 | 定義 |
|---|---|
| 牆鐘／時碼 | 牆鐘量真實秒數；`HH:MM:SS:FF` 標記影格（DF 用分號）。29.97 NDF 每小時差牆鐘約 3.6 秒；DF 僅跳號不丟格。 |
| 時間軸／來源／播放器 | 字幕、播放點、片段、備註與交付共用時間軸秒數；來源從母片 0 秒起算；播放器容器秒數依來源偏移。 |
| 格網／目標／呈現位置 | 第 N 格在 `N / exactFps`。目標可先投影至 UI；呈現位置須由可見 presenter 的真實畫格證實。 |

## 2. 八條不變量

### I1. FPS 來自實測，不依檔名

- 桌面讀 ffprobe `info.video.fps`，網頁量畫格 timestamp。`state.js` `FPS_SET`／`snapFps()` 支援 23.976、24、25、29.97、30；交付格率見 `shared/delivery-frame-rate.cjs`。保留實測小數再比對，不從檔名推測。
- 首支素材可初始化新專案格網；重開與重連只更新來源 metadata。背景 probe 回覆必核對格網 revision，使用者手動選過即撤銷自動初始化資格。
- NTSC 採精確有理數 `24000/1001`、`30000/1001`、`60000/1001`。`getExactFps()` 容差鎖定 `0.01`（必須小於 `0.024`，避免 24 誤判為 23.976）。

### I2. 時間軸轉時碼只有 encoreParts()

播放器、列表、時間尺與監看 TC 一律經 `encoreParts()`／`secToEncore()`。唯一例外為佇列片長：`queue.html` 依凍結 duration／fps 與 preload 共用精確格率轉為 NDF，契約涵蓋 6 小時 NTSC。

### I3. 影格格網只有 snapTimeToFrame()

| 寫入點 | 格網規則 |
|---|---|
| 定位、暫停、拖曳、逐格 | 統一走 `snapTimeToFrame()`；DF 僅影響顯示標籤。 |
| 字幕建立／載入／改 FPS | `snapCueToFrames()` 正規化端點（正片長至少 1 格）後才進 History／存檔；保留 `timed:false`。 |
| 播放點單格 OCR | 喚出凍結播放點，確認後加 2 秒再吸附格網（25 fps 跨 50 格，29.97 fps 跨 60 格）。 |
| 批次時長 | 下限向上、鄰句上限向下轉合法格點；容不下 1 格保留原句。 |
| 字幕 FPS 轉換 | 乘 `getExactFps(from) / getExactFps(to)` 再吸附目標格網，不可用四捨五入小數。 |
| ASS | `secToASS()` 用原秒數轉百分秒；自產 metadata 保留精確 frame，相容規則見[字幕樣式](技術架構說明.md#字幕樣式)。 |

### I4. 靜止讀數同源於 Media.displayTime()

#### UI 權威與實際呈現

`Media.displayTime()` 為播放器、seek bar、播放點、備註與監看 TC 的唯一讀數。暫停取 transport 已吸附權威值，播放取映回時間軸的時鐘；`tcCur` 與 `seekBar` 同 rAF 更新，In／Out 取按鍵當下值。

字幕採半開區間 `[start, end)`（IN 格出、OUT 格消、相接交界歸後句），播放疊層、列表藍標與時碼共用同次精確整數格；間隙字幕由網頁疊層繪於黑底。高格率母片（如 59.94 FPS 落於 30 FPS 專案）跨相鄰專案格共用來源畫格時，mpv 須保留該畫格並依專案格切換字幕。`Media.seek()` 先投影目標以即時回應，截圖與起播須等 `presentedTime()` 或本次呈現完成證據。

#### 各 presenter 完成證據

| 可見 presenter | 有效完成證據 |
|---|---|
| HTML video | `requestVideoFrameCallback()` 回傳 `mediaTime`；同格重用須等 `seeking === false` 且 `readyState >= 2`。 |
| mpv 播放中定位 | 命中目標的 `time-pos` 配對 `playback-restart`。 |
| mpv 暫停定位 | 命令 ACK 加目標 `time-pos`；同格無事件時主動查詢。 |
| WebCodecs | 全部可見影片與圖片繪製完成，各影片提供實際來源 timestamp（圖片無須 timestamp）。 |

等待中途切換 presenter 時改由新可見者作證。

#### 來源畫格區間、容器原點與微秒精度

- **畫格區間**。先定時間軸容差再映成來源容差。`presentationSamples()` 套 MP4 edit list 依相鄰 PTS 得區間；WebCodecs 用實際 timestamp 加索引時長，HTML／mpv 讀 `decode/source-frame-index.js`。來源 `[start, end)` 映至倒播為 `(start, end]`，裁切尾端首格保留起點。`fadeAlphaAtTimeline()` 僅吸收約 1 ULP 負誤差。解碼序 duration、平均 FPS 與預取格均不得充當呈現證據。
- **容器原點**。`shared/media-source-clock.cjs` 統一換算：FFmpeg／mpv 相對秒數用 `timestampOffset`，HTML／WebCodecs 絕對 PTS 用 `presentationTimestampOffset`；已歸零 Proxy／對齊音訊為 0 偏移。File 有界索引由 MP4Box 跳至 `moov`（WebM 讀 EBML 與首段 block），不支援時回退原路徑。
- **PCM 解碼原點**。`AudioEngine.decodeSourceAudioData()`／`normalizeSourceAudioBuffer()` 依 stream 原點換算整數 sample，裁前音或補前導靜音；AAC active edit 與 Opus pre-skip 僅消耗一次。連續波形固定 `round(duration * 4000)` sample、每 40 點取 min/max，續算核對接點 PCM 與 resampler 相位，獨立於專案格網。[媒體 intake](Electron_維護手冊.md#媒體-intake)
- **MOV 延後片長**。初期低估片長時保留被截目標，待範圍擴大重送直至畫格命中；換源或取消撤銷重試，逾時判失敗。網頁固定幀經 `presentElement()` 再取像素。
- **微秒精度**。CTS 加 edit offset 後才轉整數微秒，`sourceFrameTargetUs()` 供 HTML／WebCodecs 共用。半開 Out 上限取嚴格小於 Out 的最大整數微秒（僅吸浮點 ULP），不可固定扣 `1/120` 導致漏末格。

### I5. 逐格以 displayTime() 為基準

`stepFrame()`／`nudge()` 計算 `(round(displayTime * exactFps) + direction) / exactFps` 交 `Media.seek()`；快速輸入累積目標，舊畫格不得倒寫。一般 seek 容差 1.5 格，逐格 0.45 格；mpv 走 `time-pos` setter，長按沿逐格節流，單按附短 scrub。

時碼欄上下鍵走 `time.js`：29.97 DF `00:00:59;29` 下格為 `00:01:00;02`（59.94 DF 跳 `;04`，每 10 分整從 `;00` 起）；增減時分秒遇無效 DF 標籤取該秒首有效格。

### I6. 原始播放器時間不可覆寫暫停權威值

`TimelineTransport.observeSourceTime()` 吸收 mpv 暫停時小於 4 格的 `time-pos` 抖動，明顯跳轉吸附後才提交。已載妥來源可由較新且證實完成的定位接手，無須等候被合併的中間事件。

### I7. 片段邊界永遠是時間軸時間

offset、切割、跳轉、字幕、備註與交付一律用時間軸秒數。影片與外音共用 `sequence-time.js`；解除影音保留原 In／Out、offset、速度與反轉。辨識結果映回時間軸（反轉升冪寫入）並採凍結格網。[映射公式](技術架構說明.md#05-時間域外部是時間軸時間播放器是來源時間)

- 重連量到較長來源僅更新 runtime 證據，使用者實際拉長超出原 `dur` 才寫入持久長度與 History；較短來源仍受實長限制。
- 固定畫面先 `Seq.toSource()` 再限半開 Out／EOF；無選取導航與提前 5 格皆須先找到目標才移動。

### I8. 監看 TC 與燒入 TC 分工

| 位置 | 依據 |
|---|---|
| 監看 | `Media.displayTime()` 與專案 FPS／DF。 |
| 影片交付 | 凍結 `timelineStart` 與該列輸出 FPS（預設沿用專案，可逐列覆寫；僅 29.97／59.94 可用 DF）。 |
| WAV | 無畫面與燒入 TC。 |

燒錄字幕依該列輸出 FPS 與 In 點在對應影格／交錯場繪製；ASS 檔保留原時間；舊佇列沿用入列快照。改交付 FPS 保留所有秒數。針對 MKV 粗時基導致 23.976 跳重複格：距名義格點最多半個來源 tick 時才補償（上限 0.5 ms），首格留原 PTS 且後格不得更早，補償先於裁切／變速／反轉並保留 VFR 缺口，由 `exportCadenceNative.test.js` 逐格驗像素。

## 3. 呈現生命週期

1. **定位**。Media 吸附目標，同步停舊 element、buffer 與 clone。`media-presentation-core.js` 最多保 1 個 in-flight 加最新 pending；新 seek、reset 或換源撤銷舊請求，等待期間可改 play／pause。
2. **呈現**。session 暫停 presenter、映射來源，等可見畫格滿足 [I4](#i4-靜止讀數同源於-mediadisplaytime) 才提交呈現位置；裸 ACK、逾時或過期畫格皆不成立。
3. **整組起播**。固定目標更新作用片段配線，`prepareElements().ready` 等齊全部聲道與 overlap voice 後再依最新意圖起播、驗 readiness 與時鐘並單次 commit；晚回覆超容差最多重備一次，等待／失敗／取消時阻擋背景自啟。[聲音交接](技術架構說明.md#播放聲音的唯一-owner)
4. **跨片段與片尾**。tick 與 ended 共用轉場：同 tick 先套配線再起播；進間隙或外音尾段先停舊載體再接虛擬時鐘。未裁切快徑僅容 ULP 誤差，裁切 1 格必於 Out 轉場。
5. **換源與失連**。mpv `end-file` 配對 playlist entry 與 session（同路徑重載仍為新 session）。真失連即停播與等待並收尾 follower；轉由間隙／純音虛擬時鐘後，舊 ended／失連不得停播。倒帶依實際畫格節流，停止後切回母素材。

## 4. 關鍵 owner

| 模組 | 唯一責任 |
|---|---|
| `time.js`、`shared/delivery-frame-rate.cjs` | 精確有理數 FPS、DF／NDF 標籤、frame snap 與交付格率對照 |
| `state.js`、`clip-model.js`、`subtitle-model.js` | 專案格網 revision、片段交易／固定幀限制、字幕格網與至少 1 格准入 |
| `sequence-time.js`、`sequence.js`、`electron/mpv-host.js` | 影片／外音速度與反轉映射、`mpv-host.js` 暫停字幕時鐘對齊（`subtitleTarget`） |
| `subtitle-preview-index.js`、`tcparse.js`、`subio.js` | 專案格可視字幕查詢、時碼輸入與組字保護、FPS 轉換與批次時長 |
| `media-presentation-core.js`、`media.js`、`media-playback-runtime.js` | 請求／pending／play 意圖、`displayTime()`、presenter 切換與接續起播 |
| `audio-engine.js`、`audio-placement-playback.js`、`media-player-adapter.js` | 整組聲道就緒與 commit、overlap voice、HTML／mpv 來源時鐘與延後定位 |
| `transport-controller.js`、`timeline-interaction-engine.js`、`media-loader.js` | 逐格／JKL／倒帶／In-Out、時間軸手勢、載入與 mpv listener 資格 |
| `decode/demux.js`、`decode/source-frame-index.js`、`decode/player.js` | CTS 呈現區間索引、多層畫格證據與 Canvas 發布 |
| `timeline-renderer.js`、`delivery-list.js`、`delivery-job.js` | 刻度／播放點同源顯示、凍結起點與逐列交付格率 |
| `electron/main.js`、`electron/queue-preload.js`、`electron/queue.html`、`electron/export-plan.js` | 佇列片長精確格率、輸出有理數格率與轉碼（H.264 不猜測 copy 資格） |

## 5. 常見失敗排查

| 症狀 | 優先檢查 |
|---|---|
| 時間尺與播放器差數秒 | 是否以牆鐘拼時碼或四捨五入 NTSC；回歸 `encoreParts()` 與共用有理數。 |
| 右鍵跳 2 格或左鍵不動 | 逐格是否讀了浮點原始時間或被舊請求倒寫；須從 `displayTime()` 整數格推進。 |
| 左右鍵無反應 | 查單格容差、mpv `time-pos` setter、pending 資格、連按累積及是否缺畫格證據。 |
| seek 後起播見舊畫面或先出聲 | 查最新播放意圖、`playback-restart` 配對與背景音訊起播阻擋。 |
| Proxy 跳轉短回音、原地重播正常 | 查 native mute ACK、延遲單軌就緒測 PCM 對齊，避免 buffering 過早啟動 follower 觸發 drift correction。 |
| 純字幕專案移動播放點預覽未動 | 確認無片時仍發統一 seeked／playhead invalidation，消費端僅看 `displayTime()`。 |

## 6. 驗證

時間改動先跑對應測試，再依[開發與驗證](開發與驗證.md)執行真機播放驗收。

| 驗證面向 | 主要測試 |
|---|---|
| 有理數、DF、格網與長片時碼 | `time.test.js` |
| 呈現生命週期、取消與播放意圖 | `mediaPresentationCore.test.js`、`mediaPresentationRuntime.test.js` |
| 單格字幕、相接交界與列表跟隨 | `subtitlePreviewIndex.test.js`、`subtitlePlaybackFollow.test.js` |
| 正反向原生字幕與交錯場輸出 | `mpvSubtitleTimingNative.test.js`、`exportCadenceNative.test.js` |
| 時間域、逐格、JKL 與來源原點 | `timelineTransport.test.js`、`transportController.test.js`、`webSourceClock.test.js`、`desktopAudioSourceClock.test.js` |
| PCM 原點、背景起播、回音與波形接縫 | `decodedSourceAudioClock.test.js`、`decodedSourceAudioClockNative.test.js`、`mediaPlacementAudio.test.js`、`audioScrubOwnership.test.js`、`proxyAudioHandoffEcho.test.js`、`audioElementStartReadiness.test.js`、`continuousSourceWaveformNative.test.js` |

真機三片矩陣為 `V_MAMAMOO_FTR_24fps_51FM.mov`、`V_拼桌_FTR_24FPS_51FM+20FM_30P.mxf`、`V_心機特務_FTR.mp4`：核對中尾段長 seek、逐格與長按、seek 後立即 play／pause、JKL、倒帶回母素材，並以實際畫格與 PCM 驗證而非僅看 Promise 或 TC 字串。新增時間邊界須同步更新 `FPS-SYNC`、契約測試與本文件責任表。
