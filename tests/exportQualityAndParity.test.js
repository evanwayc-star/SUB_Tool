// @subtool-ci windows
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildExportSnapshot } from '../src/delivery-job.js';
import { createDeliveryList, suggestKbps } from '../src/delivery-list.js';
import { freezeExportSubmission, subtitleCuesForSubmission } from '../src/delivery-submission.js';
import { renderASS } from '../src/formats.js';
import { ASS_PLAY_RES, assPlayResX, hexToAssColor, STYLE_DEFAULTS, styleToAssStyleLine, verticalAssCols } from '../src/substyle.js';
import { planSubtitleBackgroundLayouts } from '../src/subtitle-background-layout.js';
import { nativeTestTools } from './fixtures/native-tools.cjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ExportPlan = require(path.join(ROOT, 'electron/export-plan.js'));
const { deliveryVideoEncoderArgs } = require(path.join(ROOT, 'electron/ffmpeg-execution-engine.js'));
const { ffmpeg: FFMPEG } = nativeTestTools();
const SARASA_FONT = path.join(ROOT, 'font', '更紗黑體', 'sarasa-mono-tc-nerd-regular.ttf');

describe('母素材畫質保證與 Proxy／快取阻斷', () => {
  it('匯出快照與音訊計畫一律優先取用 _originalPath 母素材，絕不外洩處理後快取路徑', () => {
    const motherVideo = 'D:/Masters/4K_Original_Master.mov';
    const derivedCacheWav = 'D:/Masters/.subtool_Cache/0123456789abcdef/audio-effects/effect.wav';
    const motherExtAudio = 'D:/Masters/VO_Master_24bit.wav';
    const derivedExtCache = 'D:/Masters/.subtool_Cache/fedcba9876543210/audio-effects/vo_norm.wav';

    const snapshot = buildExportSnapshot({
      state: {
        clips: [{
          id: 'c1',
          name: '4K_Original_Master.mov',
          path: derivedCacheWav,
          _originalPath: motherVideo,
          audioSourceId: 'src-v1',
          primary: true,
          in: 0,
          out: 5,
          offset: 0,
          vtrack: 0,
          natW: 3840,
          natH: 2160,
        }],
        videoTracks: [{ visible: true }],
        externalAudioState: [],
        audioProject: {
          buses: [{ id: 'a1', name: 'A1' }],
          sourceMaps: {
            'src-v1': { channels: [{ sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['a1'] }] },
            'src-ext': { channels: [{ sourceStream: 0, sourceChannel: 0, enabled: true, gain: 1, busIds: ['a1'] }] },
          },
          exportLayout: { streams: [{ id: 's1', layout: 'mono', busIds: ['a1'] }] },
        },
      },
      mediaTracks: [
        { source: 'video', file: 'D:/Masters/.subtool_Cache/0123456789abcdef/ch_00.m4a', kind: 'element', volume: 1, sourceStream: 0, sourceChannel: 0 },
      ],
      liveExternalSources: [{
        audioSourceId: 'src-ext',
        name: 'VO_Master_24bit.wav',
        path: derivedExtCache,
        _originalPath: motherExtAudio,
        in: 0,
        out: 5,
        offset: 0,
      }],
      sequenceEnd: 5,
    });

    expect(snapshot.clips[0].path).toBe(motherVideo);
    expect(snapshot.clips[0].audio[0].file).toBe(motherVideo);
    expect(snapshot.audioPlan.buses[0].inputs.map(inp => inp.file)).toEqual([motherVideo, motherExtAudio]);
  });

  it.each([
    'D:/Project/.subtool_Cache/0123456789abcdef/proxy.mp4',
    'D:/Project/.subtool_Cache/0123456789abcdef/ch_00.m4a',
    'D:/Project/.subtool_Cache/0123456789abcdef/wave.wav',
    'D:/Project/.subtool_Cache/0123456789abcdef/audio-effects/norm.wav',
    'D:/Project/.subtool_Cache/clip-frames/frame01.png',
  ])('純匯出計畫直接拒絕任何 .subtool_Cache 預覽或快取檔案：%s', cachePath => {
    expect(() => ExportPlan.prepareDeliveryPayload({
      format: 'h264',
      width: 1920,
      height: 1080,
      fps: 25,
      duration: 5,
      videoKbps: 8000,
      outPath: 'D:/Out/final.mp4',
      clips: [{ path: cachePath, type: 'video', in: 0, out: 5, offset: 0 }],
    })).toThrow(/不能使用 Proxy 或播放快取/);
  });
});

describe('高解析度預設碼率、Lanczos 銳利縮放與高品質編碼器設定', () => {
  it('4K 專案開啟匯出時自動採用高碼率（約 25 Mbps），1080p 維持 8000 kbps 基準', () => {
    const list4k = createDeliveryList({ projectTag: 'UHD', fps: 24, canvasW: 3840, canvasH: 2160 });
    expect(list4k.get(0).kbps).toBe(suggestKbps({ w: 3840, h: 2160 }));
    expect(list4k.get(0).kbps).toBeGreaterThanOrEqual(24000);

    const listFhd = createDeliveryList({ projectTag: 'FHD', fps: 24, canvasW: 1920, canvasH: 1080 });
    expect(listFhd.get(0).kbps).toBe(8000);
  });

  it('所有縮放濾鏡啟用 flags=lanczos，且 H.264 交付編碼器給足 1.5 倍峰值餘裕與高品質 preset', () => {
    const { args } = ExportPlan.buildDeliveryArgv({
      format: 'h264',
      width: 1920,
      height: 1080,
      fps: 25,
      duration: 4,
      videoKbps: 12000,
      outPath: 'C:/out/sharp.mp4',
      videoTracks: [{ vt: 0, scale: 1, posX: 0.5, posY: 0.5, opacity: 1 }],
      clips: [{ path: 'C:/master/uhd.mov', type: 'video', vtrack: 0, in: 0, out: 4, offset: 0, natW: 3840, natH: 2160 }],
    }, {
      hasAudioStream: () => false,
      vencArgsBitrate: kbps => deliveryVideoEncoderArgs('libx264', kbps),
    });
    const fc = args[args.indexOf('-filter_complex') + 1];
    expect(fc).toContain('scale=1920:1080:flags=lanczos');
    expect(args).toContain('-preset');
    expect(args[args.indexOf('-preset') + 1]).toBe('medium');
    expect(args[args.indexOf('-profile:v') + 1]).toBe('high');
    expect(args[args.indexOf('-maxrate') + 1]).toBe('18000k');
  });
});

describe('字幕編輯模式與匯出燒錄樣式／比例一致性', () => {
  it('非背景盒陰影透明度與編輯模式 CSS rgba(0,0,0,.85) 對齊為 85% (&H26000000)', () => {
    const line = styleToAssStyleLine('Default', { ...STYLE_DEFAULTS, bgBox: false, shadow: 3 }, ASS_PLAY_RES.y);
    const fields = line.replace(/^Style:\s*/, '').split(',');
    expect(fields[6]).toBe(hexToAssColor('#000000', 0.85));
  });

  it('非 16:9 畫布（如 9:16 直式與 2.39:1 寬銀幕）依畫布比例推導 PlayResX，避免直書多列重疊或旋轉偏移', () => {
    expect(assPlayResX(1920, 1080)).toBe(1920);
    expect(assPlayResX(3840, 2160)).toBe(1920);
    const vwwVertical = assPlayResX(1080, 1920);
    expect(vwwVertical).toBe(608);
    const cols = verticalAssCols({ ...STYLE_DEFAULTS, vertical: true, fontSize: 80, lineSpacing: 1 }, '第一行\n第二行', vwwVertical, 1080);
    // 在 1080×1920 輸出幀上，字級與列距都按 1920/1080 放大；兩列像素間距須等於 80 * (1920/1080) ≈ 142px，絕不重疊
    const colGapPx = (cols[1].x - cols[0].x) * (1080 / vwwVertical);
    const glyphSizePx = 80 * (1920 / 1080);
    expect(Math.abs(colGapPx - glyphSizePx)).toBeLessThan(2);
  });

  it('2.40:1 寬銀幕專案匯出至固定 16:9 規格（如 MOD-FHD）時，先於專案畫布比例燒錄字幕再補黑邊，不掉進上下黑邊', () => {
    const { args } = ExportPlan.buildDeliveryArgv({
      format: 'mod-fhd',
      width: 1920,
      height: 1080,
      canvasW: 1920,
      canvasH: 800,
      fps: 29.97,
      duration: 5,
      videoKbps: 7280,
      assFileName: 'sub.ass',
      outPath: 'C:/out/mod.ts',
      videoTracks: [{ vt: 0 }],
      clips: [{ path: 'C:/master/trailer_scope.mov', type: 'video', vtrack: 0, in: 0, out: 5, offset: 0, natW: 1920, natH: 800 }],
    }, { hasAudioStream: () => false });
    const fc = args[args.indexOf('-filter_complex') + 1];
    expect(fc).toContain('color=c=black:s=1920x800:');
    expect(fc.indexOf('ass=sub.ass')).toBeLessThan(fc.indexOf('pad=1920:1080:'));
  });
});

describe.skipIf(!existsSync(FFMPEG))('原生 FFmpeg 畫質銳利度與字幕落點像素驗收', () => {
  it('實際以母素材高頻細節與燒錄字幕匯出 MP4，讀回像素驗證畫面不退化且字幕位置精準無模糊', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'subtool-quality-'));
    const run = (args, cwd = dir) => {
      const res = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', ...args], {
        cwd,
        encoding: null,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30000,
      });
      if (res.status !== 0) {
        throw new Error(Buffer.from(res.stderr || '').toString('utf8'));
      }
      return res.stdout;
    };

    try {
      // 建立具銳利雙色塊與高對比邊界的 1280×534 (2.40:1) 母素材
      const masterPath = path.join(dir, 'master_scope.mov');
      run([
        '-y', '-f', 'lavfi',
        '-i', 'color=c=#102030:s=1280x534:r=25:d=1,drawbox=x=600:y=120:w=80:h=80:c=#f0f0f0:t=fill',
        '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p',
        masterPath,
      ]);

      const fontsDir = path.join(dir, 'fonts');
      mkdirSync(fontsDir);
      if (existsSync(SARASA_FONT)) {
        copyFileSync(SARASA_FONT, path.join(fontsDir, path.basename(SARASA_FONT)));
      }

      const vww = assPlayResX(1280, 534);
      const tracks = [{
        ...STYLE_DEFAULTS,
        font: existsSync(SARASA_FONT) ? 'Sarasa Mono TC Nerd' : 'Arial',
        fontSize: 90,
        color: '#ffffff',
        outlineColor: '#000000',
        outline: 3,
        shadow: 0,
        posX: 50,
        posY: 88,
        align: 'center',
        valign: 'bottom',
      }];
      const cues = [{ id: 'c1', start: 0, end: 1, text: '田高品質字幕田', track: 0 }];
      const submission = freezeExportSubmission({
        clips: [{ path: masterPath, type: 'video', vtrack: 0, in: 0, out: 1, offset: 0, natW: 1280, natH: 534 }],
        videoTracks: [{ vt: 0, visible: true, scale: 1, posX: 0.5, posY: 0.5, opacity: 1 }],
        duration: 1,
        timelineStart: 0,
        audioPlan: null,
      }, {
        cues,
        tracks,
        fps: 25,
        canvasW: 1280,
        canvasH: 534,
        backgroundLayouts: planSubtitleBackgroundLayouts(cues, tracks, {
          vww,
          vwh: ASS_PLAY_RES.y,
          measureLineWidth: line => line.length * 65,
        }),
      });

      const assText = renderASS(subtitleCuesForSubmission(submission), {
        fps: 25,
        tracks,
        vww,
        vwh: ASS_PLAY_RES.y,
        backgroundLayouts: submission.backgroundLayouts,
      });
      writeFileSync(path.join(dir, 'burn.ass'), assText, 'utf8');

      const outPath = path.join(dir, 'deliverable.mp4');
      const plan = ExportPlan.buildDeliveryArgv({
        format: 'h264',
        width: 1280,
        height: 534,
        canvasW: 1280,
        canvasH: 534,
        fps: 25,
        duration: 1,
        videoKbps: 10000,
        assFileName: 'burn.ass',
        outPath,
        videoTracks: submission.videoTracks,
        clips: submission.clips,
        audioPlan: null,
      }, {
        hasAudioStream: () => false,
        fontsDir,
        vencArgsBitrate: kbps => deliveryVideoEncoderArgs('libx264', kbps),
      });

      run(plan.args, dir);

      // 讀回成品第 5 格的原始 RGB24 像素，實測母素材邊緣銳利度與字幕實際像素座標
      const W = 1280, H = 534;
      const rgb = run([
        '-ss', '0.2', '-i', outPath,
        '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
      ]);
      expect(rgb).toHaveLength(W * H * 3);

      const lumaAt = (x, y) => {
        const idx = (y * W + x) * 3;
        return 0.299 * rgb[idx] + 0.587 * rgb[idx + 1] + 0.114 * rgb[idx + 2];
      };

      // 1. 母素材方塊邊界 (x=600) 內外亮度落差銳利（無 Proxy 放大糊邊）
      expect(lumaAt(595, 160)).toBeLessThan(45);
      expect(lumaAt(605, 160)).toBeGreaterThan(220);

      // 2. 燒錄字幕白色字芯亮度 > 235，且水平置中於 x≈640、底邊貼齊 posY=88% (y≈470)
      let minX = W, maxX = -1, minY = H, maxY = -1, peakWhite = 0;
      for (let y = 340; y < H; y++) {
        for (let x = 200; x < W - 200; x++) {
          const l = lumaAt(x, y);
          if (l > peakWhite) peakWhite = l;
          if (l > 180) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      expect(peakWhite).toBeGreaterThan(235);
      expect(Math.abs((minX + maxX) / 2 - W * 0.5)).toBeLessThan(8);
      expect(Math.abs(maxY - H * 0.88)).toBeLessThan(12);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
