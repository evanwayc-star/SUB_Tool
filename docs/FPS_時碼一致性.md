# FPS／時碼一致性

修改時碼、seek、逐格、倒帶、播放點或 presenter 前必讀 §2；查程式執行 `git grep -n FPS-SYNC -- src`。定位成功一律以[呈現生命週期](#3-呈現生命週期)的實際畫格與聲音證據為準。

## 1. 時間域名詞

| 名詞 | 定義 |
|---|---|
| 牆鐘／時碼 | 牆鐘為真實秒數；`HH:MM:SS:FF` 標記影格（DF 用分號）。29.97 NDF 每小時慢牆鐘約 3.6 秒；DF 僅跳號不丟格。 |
| 時間軸／來源／播放器 | 字幕、片段、備註與交付用時間軸秒數；來源自母片 0 秒起算；播放器容器秒數依來源原點偏移。 |
| 格網／目標／呈現位置 | 第 `N` 格為 `N / exactFps`。目標可先投影 UI；呈現位置須由可見 presenter 真畫格證實。 |

## 2. 八條不變量

### I1. FPS 來自實測，不依檔名

桌面讀 ffprobe `info.video.fps`，網頁量畫格 timestamp。`state.js` `FPS_SET`／`snapFps()` 支援 `23.976`、`24`、`25`、`29.97`、`30`；交付格率見 `shared/delivery-frame-rate.cjs`。NTSC 採有理數 `24000/1001`、`30000/1001`、`60000/1001`，`getExactFps()` 容差鎖 `0.01`（避免 `24` 誤判為 `23.976`）。

### I2. 時間軸轉時碼只有 encoreParts()

播放器、字幕列表、時間軸尺規與監看 TC 一律經 `encoreParts()`／`secToEncore()`（`timeline-renderer.js` `drawRuler` 在 NTSC NDF／DF 皆按時碼整秒有效起始格步進，消除重複秒標與刻度偏移）。唯一獨立實作為 `queue.html` 片長，依凍結 duration／fps 與 preload 精確格率轉 NDF。

### I3. 影格格網只有 snapTimeToFrame()

| 寫入點 | 規則 |
|---|---|
| 定位、暫停、拖曳、逐格與後續匯入 offset | 統一走 `snapTimeToFrame()`；DF 僅影響標籤 |
| 字幕建立／載入／改 FPS | `snapCueToFrames()` 正規化（正片長至少 1 格）後進 History／存檔；保留 `timed: false` |
| 單格 OCR、批次時長與 FPS 轉換 | 單格 OCR 自凍結播放點加 2 秒吸附；FPS 轉換乘 `getExactFps(from) / getExactFps(to)` 再吸附 |
| ASS | `secToASS()` 用原秒數轉百分秒；自產 metadata 存精確 frame 與內容指紋（[字幕樣式](技術架構說明.md#字幕樣式)） |

### I4. 靜止讀數同源於 Media.displayTime()

`Media.displayTime()` 為播放器、seek bar、播放點、備註、暫停態 `WCPreview`／淡化預覽與監看 TC 的唯一讀數。字幕採半開區間 `[start, end)`，疊層、藍標與時碼共用同次精確整數格。截圖與起播須等 `presentedTime()` 完成證據：

| 可見 presenter | 有效完成證據 |
|---|---|
| HTML video | `requestVideoFrameCallback()` 回 `mediaTime`；同格重用須 `seeking === false` 且 `readyState >= 2` |
| mpv 播放／暫停定位 | 播放中為目標 `time-pos` 配 `playback-restart`；暫停為命令 ACK 加目標 `time-pos` |
| WebCodecs | 全部可見影片與圖片繪完且各影片提供實際來源 timestamp |

- **畫格區間、fMP4 與原點**：依 MP4 edit list、fMP4 `moof`/`trun` 與 `decode/source-frame-index.js` 計來源區間（倒播為 `(start, end]`）；`shared/media-source-clock.cjs` 統一 FFmpeg／mpv 與 HTML／WebCodecs 原點；半開 Out 取嚴格小於 Out 的最大整數微秒。
- **PCM 原點**：`normalizeSourceAudioBuffer()` 依 stream 原點對齊整數 sample，AAC edit／Opus pre-skip 僅消一次；連續波形採 `round(duration * 4000)` 獨立於專案格網。

### I5. 逐格與時碼輸入邏輯檢核

- `stepFrame()`／`nudge()` 以 `(round(displayTime * exactFps) + direction) / exactFps` 交 `Media.seek()`，快按累積目標，舊畫格不倒寫（一般容差 1.5 格、逐格 0.45 格）。
- `tcparse.js` 與 `time.js` 強制驗證全站時碼欄（含播放器、字幕列、位移面板與片段速度／淡化對話框；播放器時碼欄另支援貼上 `HH:MM:SS` 或 `MM:SS` 短格式自動補 `:00` 格數跳轉）：時／分／秒限 `00–59`、格數 `< 名義 FPS`；在 `29.97 DF`（跳 `00–01`）與 `59.94 DF`（跳 `00–03`）的非整十分鐘 `00` 秒拒絕跳號格或自動進位夾至起始有效格（`02`／`04`）；切換專案 FPS 時同步更新上限並收斂殘留格數。

### I6. 原始播放器時間不可覆寫暫停權威值

`TimelineTransport.observeSourceTime()` 吸收 mpv 暫停時 `<4` 格 `time-pos` 抖動，明顯跳轉吸附後才提交。

### I7. 片段邊界永遠是時間軸時間

offset、切割、跳轉、字幕、備註、辨識結果與交付皆用時間軸秒數（[映射公式](技術架構說明.md#05-時間域外部是時間軸時間播放器是來源時間)）。固定畫面先 `Seq.toSource()` 再限半開 Out／EOF。

### I8. 監看 TC 與燒入 TC 分工

監看 TC 依 `Media.displayTime()` 與專案 FPS／DF；影片交付依凍結 `timelineStart` 與該列輸出 FPS（僅 `29.97`／`59.94` 可用 DF，且入列前預檢 `drawtext` 濾鏡）。MKV 粗時基距名義格點最多半個來源 tick（上限 `0.5 ms`）才補償。

## 3. 呈現生命週期

1. **定位**：Media 吸附目標並停舊音訊；`media-presentation-core.js` 至多 1 筆 in-flight 加最新 pending，新請求或 reset 立即撤銷舊請求。
2. **呈現**：暫停 presenter、映射來源，等可見畫格滿足 [I4](#i4-靜止讀數同源於-mediadisplaytime) 才提交；無視訊序列統一走 `_virtualTimeline()`。
3. **整組起播**：更新作用片段配線，`prepareElements().ready` 等齊全聲道與 overlap voice 後單次 commit（[聲音交接](技術架構說明.md#播放聲音的唯一-owner)）。
4. **跨片段與換源**：tick 與 ended 共用轉場（裁切 1 格必於 Out 轉場，視訊軌隱藏時即時重對齊載體）；倒帶抵首幀自動停止並回母素材。

## 4. 關鍵 owner 與排查

| 症狀 | 優先檢查模組與原因 |
|---|---|
| 時間尺與播放器差數秒或重秒 | `time.js`、`timeline-renderer.js` 是否繞過 `encoreParts()`／有理數 FPS |
| 時碼輸入無反應或超界未攔截 | `tcparse.js`、`menus.js` 欄位覆寫、`dlg-tc-input` 綁定、DF 跳號格與 `tc-revalidate` |
| 逐格跳 2 格或 seek 閃舊畫面 | `media-presentation-core.js`、`decode/player.js` 單格容差、畫格證據與 `mpv` 載體對齊 |
| 無影片專案仍觸發舊播放器或未停尾 | `media.js` `_virtualTimeline()` 與 `media-playback-runtime.js` 片尾自動暫停 |
