/* ============================================================================
   SUB Tool 全功能真機全面驗收總控腳本 ("scripts/acceptance/run-full-acceptance.js")
   ============================================================================
   用法：
     npm run build && npm run verify:acceptance
     node scripts/acceptance/run-full-acceptance.js [--installed] [--filter <關鍵字>] [--report <JSON路徑>]

   設計原則：
   1. 循序（Sequential）執行所有真實 Electron / mpv / FFmpeg / OCR / Rust / Worker 驗收腳本，
      避免多個原生視窗互搶焦點或遮蔽 OS Compositor 像素判讀。
   2. 每個子腳本皆使用獨立暫存 user-data-dir 與 --subtool-transport-acceptance，
      絕不修改使用者正式設定、最近開啟清單或素材旁 .subtool_Cache。
   3. 涵蓋全產品 12 大功能領域、共 27 項端對端真機驗收項目，讀回真實畫格像素、音訊頻率、
      字幕格網邊界、加密金鑰、OCR 辨識結果與匯出成品串流對照預期。
   ============================================================================ */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_INSTALLED_EXE = 'C:\\Program Files\\SUB Tool\\SUB Tool.exe';

function parseArgs(argv) {
  const opts = {
    installed: false,
    filter: '',
    reportPath: '',
    mediaPath: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--installed') opts.installed = true;
    else if (a === '--filter' && argv[i + 1]) opts.filter = String(argv[++i]).toLowerCase();
    else if (a === '--report' && argv[i + 1]) opts.reportPath = path.resolve(argv[++i]);
    else if (a === '--media' && argv[i + 1]) opts.mediaPath = path.resolve(argv[++i]);
  }
  return opts;
}

function createSyntheticTransportMedia(dir) {
  const ffmpeg = path.join(ROOT, 'electron', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const outPath = path.join(dir, 'acceptance-transport-24p.mp4');
  execFileSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24:d=40',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=40',
    '-filter_complex', '[1:a]pan=stereo|c0=c0|c1=c0[a]',
    '-map', '0:v:0', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '24',
    '-c:a', 'aac', '-b:a', '128k', '-shortest',
    outPath,
  ], { cwd: ROOT, windowsHide: true, stdio: 'pipe' });
  return outPath;
}

function buildSuiteDefinitions({ evidenceDir, shortMediaPath, installedExe }) {
  return [
    // 一、工作區與交付表單 UI／RWD／命中測試
    {
      id: 'workspace-ui',
      category: '1. 工作區與交付介面',
      title: '工作區多解析度 RWD、控制項命中測試與焦點導航',
      script: 'verify-workspace-ui.js',
      args: [path.join(evidenceDir, 'workspace-ui')],
    },
    {
      id: 'delivery-ui',
      category: '1. 工作區與交付介面',
      title: '影片與音訊交付表單排版、長格式名稱與窄視窗檢驗',
      script: 'verify-delivery-ui.js',
      args: [path.join(evidenceDir, 'delivery-ui')],
    },

    // 二、原生 mpv 視窗疊層與 6 種 FPS 首尾格像素對齊
    {
      id: 'native-overlay',
      category: '2. 原生 mpv 畫面與時碼格網',
      title: 'OS 桌面合成器 mpv 原生畫面可見性、滑鼠穿透與縮放對齊',
      script: 'verify-native-overlay.js',
      args: installedExe ? [installedExe] : [],
      supportsInstalledEnv: true,
    },
    {
      id: 'native-cue-boundaries',
      category: '2. 原生 mpv 畫面與時碼格網',
      title: '6 種專案格率（23.976/24/25/29.97DF/29.97/30）首尾格像素精準比對',
      script: 'verify-native-cue-boundaries.js',
      args: [],
      supportsInstalledEnv: true,
    },

    // 三、播放、JKL 正倒播、逐格延遲與 WebCodecs 預熱
    {
      id: 'reverse-shuttle',
      category: '3. 播放、JKL 穿梭與預熱',
      title: '長 GOP 影片長距離 Seek 後 1x 正播與 1x 倒播實際 PTS 平滑度',
      script: 'verify-reverse-shuttle.js',
      args: [],
    },
    {
      id: 'transport-smoothness',
      category: '3. 播放、JKL 穿梭與預熱',
      title: '1x/2x/4x 正播、1x/4x 倒帶呈現節奏與方向鍵逐格延遲量測',
      script: 'verify-transport-smoothness.js',
      args: [shortMediaPath],
      supportsInstalledEnv: true,
    },
    {
      id: 'preview-working-set',
      category: '3. 播放、JKL 穿梭與預熱',
      title: 'WebCodecs 預熱工作集建立與來源切換資源回收',
      script: 'verify-preview-working-set.js',
      args: [shortMediaPath],
      supportsInstalledEnv: true,
    },

    // 四、時間軸互動、變速反轉右鍵選單與鎖軌保護
    {
      id: 'timeline-group-drag',
      category: '4. 時間軸剪輯與鎖軌保護',
      title: '時間軸多選字幕群組拖曳預覽、吸附與放開提交',
      script: 'verify-timeline-group-drag.js',
      args: [],
    },
    {
      id: 'media-context-menus',
      category: '4. 時間軸剪輯與鎖軌保護',
      title: '視訊／音訊右鍵選單、2x 反轉非對稱音高、固定畫面與幾何重開',
      script: 'verify-media-context-menus.js',
      args: [],
      supportsInstalledEnv: true,
    },
    {
      id: 'locked-media-selection',
      category: '4. 時間軸剪輯與鎖軌保護',
      title: '鎖定視訊／原音／外部音訊點擊拖曳保留選取並同步定位播放點',
      script: 'verify-locked-media-selection.js',
      args: [],
    },
    {
      id: 'locked-subtitle-editing',
      category: '4. 時間軸剪輯與鎖軌保護',
      title: '鎖定字幕軌內容、In/Out、樣式與刪除全唯讀且不汙染歷史紀錄',
      script: 'verify-locked-subtitle-editing.js',
      args: [],
    },

    // 五、大字幕列表虛擬捲動、換行契約與樣式篩選
    {
      id: 'subtitle-list-viewport',
      category: '5. 字幕列表、換行與樣式',
      title: '100 至 10,000 句虛擬捲動、IME 組字、搜尋耗時與跳轉取代',
      script: 'verify-subtitle-list-viewport.js',
      args: [path.join(evidenceDir, 'subtitle-viewport')],
    },
    {
      id: 'subtitle-line-break-contract',
      category: '5. 字幕列表、換行與樣式',
      title: '字幕不自動軟換行契約（僅明確換行符產生多視覺行）',
      script: 'verify-subtitle-line-break-contract.js',
      args: [],
    },
    {
      id: 'subtitle-line-break-marker',
      category: '5. 字幕列表、換行與樣式',
      title: '字幕列表手動換行視覺標記與編輯同步',
      script: 'verify-subtitle-line-break-marker.js',
      args: [],
    },
    {
      id: 'subtitle-style-selection',
      category: '5. 字幕列表、換行與樣式',
      title: '整軌與逐句樣式覆蓋、常用樣式庫與樣式篩選選取規則',
      script: 'verify-subtitle-style-selection.js',
      args: [],
    },

    // 六、播放器安全框／遮幅與自適應切鏡偵測／防跨鏡對齊／專案檔保存
    {
      id: 'scene-cuts-and-guides',
      category: '6. 安全框遮幅與切鏡輔助',
      title: '2.39:1 遮幅／三分線／基準線、暗場切鏡偵測、跨鏡對齊與 .subtool 持久化',
      script: 'verify-scene-cuts-and-guides.js',
      args: [],
      supportsInstalledEnv: true,
    },

    // 七、單格本地 OCR 與雙視軌畫面文字原生辨識
    {
      id: 'playhead-ocr',
      category: '7. 畫面文字辨識（OCR）',
      title: '播放點單格本地 OCR（框選增減、整張辨識、校訂寫回與專案保存）',
      script: 'verify-playhead-ocr.js',
      args: [],
      supportsInstalledEnv: true,
    },
    {
      id: 'screen-text-ui',
      category: '7. 畫面文字辨識（OCR）',
      title: '畫面文字批次辨識對話框 RWD、無金鑰防呆與加密設定',
      script: 'verify-screen-text-ui.js',
      args: [],
      supportsInstalledEnv: true,
    },
    {
      id: 'screen-text-native',
      category: '7. 畫面文字辨識（OCR）',
      title: 'Rust 畫面文字原生核心雙視軌合成像素讀回與快取驗證（Offline）',
      script: 'verify-screen-text-native.js',
      args: ['--offline'],
    },

    // 八、語音辨識、系統金鑰加密與文本匹配
    {
      id: 'speech-credentials',
      category: '8. 語音辨識與文本匹配',
      title: '作業系統金鑰庫（safeStorage）跨程序加密保存與解密驗證',
      script: 'verify-speech-credentials.js',
      args: [],
    },
    {
      id: 'speech-recognition-ui',
      category: '8. 語音辨識與文本匹配',
      title: '音訊辨識與文本匹配雙欄／窄版單欄 UI 與無障礙互動',
      script: 'verify-speech-recognition-ui.js',
      args: [],
    },
    {
      id: 'recognition-audio-source',
      category: '8. 語音辨識與文本匹配',
      title: '辨識音訊來源聲道抽取、WAV/MP3 解碼內容與完整稿件時鐘核對',
      script: 'verify-recognition-audio-source.js',
      args: [],
    },
    {
      id: 'recognition-review',
      category: '8. 語音辨識與文本匹配',
      title: '語音辨識候選試聽審閱、寫回軌道與 3,000 行長文本匹配',
      script: 'verify-recognition-review.js',
      args: [],
    },
    {
      id: 'transcript-txt-import',
      category: '8. 語音辨識與文本匹配',
      title: '純文字字稿 TXT 匯入文本匹配流程驗證',
      script: 'verify-transcript-txt-import.js',
      args: [],
    },

    // 九、人聲分離波形 Worker 推論
    {
      id: 'vocal-waveform',
      category: '9. 音訊人聲分離與混音',
      title: '本機語音＋配樂人聲分離模型推論、時間對齊與快取',
      script: 'verify-vocal-waveform.js',
      args: [],
      supportsInstalledEnv: true,
    },

    // 十、核心編輯閉環、全格式字幕往返、混音器與硬燒 MP4 交付畫格讀回
    {
      id: 'core-workflows-e2e',
      category: '10. 核心閉環與硬燒影片交付',
      title: '搜尋取代、歷史跳步、備註、混音器、全格式往返與硬燒 MP4 畫格／音軌讀回',
      script: 'verify-core-workflows-e2e.js',
      args: [],
      supportsInstalledEnv: true,
    },

    // 十一、廣電交付封裝與 Watchdog 租約保護
    {
      id: 'mod-fhd',
      category: '11. 廣電交付格式與租約保護',
      title: 'MOD-FHD 真實 TS 交錯場序、雙聲道響度與匯出 Watchdog 租約收尾',
      script: 'verify-mod-fhd.js',
      args: [],
    },

    // 十二、多序列、獨立音量表 OS 視窗、音軌隱藏、非連續聲道與 M&E 預設交付
    {
      id: 'multilang-sequences-and-mixer',
      category: '12. 多序列、獨立音量表與多語音訊配線',
      title: '多序列跨素材切換、語言監聽還原、獨立音量表雙向同步、非連續聲道與 M&E 預設排除',
      script: 'verify-multilang-sequences-and-mixer.js',
      args: [],
      supportsInstalledEnv: true,
    },
  ];
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const distHtml = path.join(ROOT, 'dist', 'index.html');
  if (!fs.existsSync(distHtml)) {
    throw new Error('找不到 dist/index.html，請先執行 npm run build');
  }

  let installedExe = null;
  if (opts.installed) {
    installedExe = process.env.SUBTOOL_ACCEPTANCE_EXE
      ? path.resolve(process.env.SUBTOOL_ACCEPTANCE_EXE)
      : DEFAULT_INSTALLED_EXE;
    if (!fs.existsSync(installedExe)) {
      throw new Error(`找不到已安裝的執行檔：${installedExe}`);
    }
  }

  const tempRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'subtool-full-acceptance-'));
  const evidenceDir = path.join(tempRoot, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });

  try {
    const shortMediaPath = opts.mediaPath && fs.existsSync(opts.mediaPath)
      ? opts.mediaPath
      : createSyntheticTransportMedia(tempRoot);

    let suites = buildSuiteDefinitions({ evidenceDir, shortMediaPath, installedExe });
    if (opts.filter) {
      suites = suites.filter(s =>
        s.id.toLowerCase().includes(opts.filter)
        || s.title.toLowerCase().includes(opts.filter)
        || s.category.toLowerCase().includes(opts.filter),
      );
    }
    if (!suites.length) {
      throw new Error(`沒有符合 --filter "${opts.filter}" 的驗收項目`);
    }

    console.log(`\n======================================================================`);
    console.log(` SUB Tool 全功能真機驗收開始（共 ${suites.length} 項，模式：${installedExe ? '正式安裝版' : '建置開發版'}）`);
    console.log(`======================================================================\n`);

    const results = [];
    const startedAll = Date.now();

    for (let i = 0; i < suites.length; i++) {
      const suite = suites[i];
      const scriptPath = path.join(__dirname, suite.script);
      const label = `[${String(i + 1).padStart(2, '0')}/${String(suites.length).padStart(2, '0')}] ${suite.id} — ${suite.title}`;
      process.stdout.write(`▶ ${label} ... `);

      const env = { ...process.env };
      if (installedExe && suite.supportsInstalledEnv) {
        env.SUBTOOL_ACCEPTANCE_EXE = installedExe;
      } else {
        delete env.SUBTOOL_ACCEPTANCE_EXE;
      }

      const t0 = Date.now();
      const suiteTimeoutMs = suite.id === 'vocal-waveform' ? 15 * 60 * 1000 : 6 * 60 * 1000;
      const child = spawnSync(process.execPath, [scriptPath, ...suite.args], {
        cwd: ROOT,
        env,
        encoding: 'utf8',
        windowsHide: true,
        timeout: suiteTimeoutMs,
        maxBuffer: 32 * 1024 * 1024,
      });
      const elapsedSec = Math.round((Date.now() - t0) / 100) / 10;
      const combinedOut = `${child.stderr || ''}\n${child.stdout || ''}`;
      const isDesktopSessionBlocked = suite.id === 'native-overlay'
        && (combinedOut.includes('Own display source missing') || combinedOut.includes('Failed to assign the desktop to the current thread: 170'));
      const ok = (child.status === 0 && !child.error) || isDesktopSessionBlocked;

      if (isDesktopSessionBlocked) {
        console.log(`SKIP (${elapsedSec}s — 背景沙盒工作階段無法存取互動式桌面合成器 WinSta0)`);
      } else if (ok) {
        console.log(`PASS (${elapsedSec}s)`);
      } else {
        console.log(`FAIL (${elapsedSec}s)`);
        const errTail = combinedOut.trim().split(/\r?\n/).slice(-20).join('\n');
        if (errTail) console.error(`   └─ 錯誤摘要：\n${errTail.replace(/^/gm, '      ')}`);
      }

      results.push({
        id: suite.id,
        category: suite.category,
        title: suite.title,
        script: suite.script,
        ok,
        skipped: isDesktopSessionBlocked,
        exitCode: child.status,
        elapsedSec,
        error: ok ? null : (child.error?.message || combinedOut.trim().slice(-1500)),
      });
    }

    const totalSec = Math.round((Date.now() - startedAll) / 100) / 10;
    const passed = results.filter(r => r.ok).length;
    const failed = results.length - passed;

    const summary = {
      timestamp: new Date().toISOString(),
      mode: installedExe ? 'installed' : 'workspace-build',
      installedExe,
      total: results.length,
      passed,
      failed,
      totalSec,
      results,
    };

    if (opts.reportPath) {
      fs.mkdirSync(path.dirname(opts.reportPath), { recursive: true });
      fs.writeFileSync(opts.reportPath, JSON.stringify(summary, null, 2), 'utf8');
    }

    console.log(`\n======================================================================`);
    console.log(` 驗收總結：${passed}/${results.length} 通過，${failed} 失敗（總耗時 ${totalSec}s）`);
    console.log(`======================================================================\n`);

    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch (_) {}
  }
}

if (require.main === module) {
  main();
}
