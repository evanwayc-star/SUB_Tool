import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  buildIngestArgs,
  deliveryVideoEncoderArgs,
} = require('../electron/ffmpeg-execution-engine.js');

describe('Proxy 極短閉合 GOP（2000k）轉檔契約', () => {
  it('離線 Ingest（isStream: false）產生的 Proxy 參數必須包含 2000k 碼率與 -g 2, -keyint_min 2, -bf 0, -flags +cgop', () => {
    const args = buildIngestArgs({
      src: 'C:/media/source.mp4',
      needsProxy: true,
      proxyPath: 'C:/cache/proxy.mp4',
      encoder: 'libx264',
      isStream: false,
    });

    expect(args[args.indexOf('-b:v') + 1]).toBe('2000k');
    expect(args[args.indexOf('-maxrate') + 1]).toBe('3000k');
    expect(args[args.indexOf('-bufsize') + 1]).toBe('6000k');
    // 必須包含極短閉合 GOP（GOP=2、無 B 幀、閉合 GOP）核心參數
    expect(args).toContain('-g');
    expect(args[args.indexOf('-g') + 1]).toBe('2');
    expect(args).toContain('-keyint_min');
    expect(args[args.indexOf('-keyint_min') + 1]).toBe('2');
    expect(args).toContain('-bf');
    expect(args[args.indexOf('-bf') + 1]).toBe('0');
    expect(args).toContain('-flags');
    expect(args[args.indexOf('-flags') + 1]).toBe('+cgop');
    expect(args).toContain('-movflags');
    expect(args[args.indexOf('-movflags') + 1]).toBe('+faststart');

    // 絕對不能殘留舊有的 0.5 秒強制關鍵幀表達式
    expect(args).not.toContain('-force_key_frames');
    expect(args).not.toContain('expr:gte(t,n_forced*0.5)');
  });

  it('邊轉邊看串流 Ingest（isStream: true）亦維持極短閉合 GOP 與 fragment 輸出', () => {
    const args = buildIngestArgs({
      src: 'C:/media/source.mp4',
      needsProxy: true,
      proxyPath: 'C:/cache/stream_proxy.mp4',
      encoder: 'h264_nvenc',
      isStream: true,
    });

    expect(args[args.indexOf('-b:v') + 1]).toBe('2000k');
    expect(args[args.indexOf('-maxrate') + 1]).toBe('3000k');
    expect(args[args.indexOf('-bufsize') + 1]).toBe('6000k');
    // 統一維持 -g 2 與無 B 幀閉合 GOP
    expect(args).toContain('-g');
    expect(args[args.indexOf('-g') + 1]).toBe('2');
    expect(args).toContain('-keyint_min');
    expect(args[args.indexOf('-keyint_min') + 1]).toBe('2');
    expect(args).toContain('-bf');
    expect(args[args.indexOf('-bf') + 1]).toBe('0');
    expect(args).toContain('-flags');
    expect(args[args.indexOf('-flags') + 1]).toBe('+cgop');
    expect(args).toContain('-movflags');
    expect(args[args.indexOf('-movflags') + 1]).toBe('frag_keyframe+empty_moov+default_base_moof');
  });

  it('所有硬體加速編碼器皆統一繼承 2000k 與極短閉合 GOP 結構（-g 2）', () => {
    for (const encoder of ['h264_nvenc', 'h264_videotoolbox', 'h264_qsv', 'h264_amf']) {
      const args = buildIngestArgs({
        src: 'C:/media/source.mp4',
        needsProxy: true,
        proxyPath: `C:/cache/${encoder}_proxy.mp4`,
        encoder,
        isStream: false,
      });

      expect(args[args.indexOf('-b:v') + 1]).toBe('2000k');
      expect(args[args.indexOf('-maxrate') + 1]).toBe('3000k');
      expect(args).toContain('-g');
      expect(args[args.indexOf('-g') + 1]).toBe('2');
      expect(args).toContain('-keyint_min');
      expect(args[args.indexOf('-keyint_min') + 1]).toBe('2');
      expect(args).toContain('-bf');
      expect(args[args.indexOf('-bf') + 1]).toBe('0');
      expect(args).toContain('-flags');
      expect(args[args.indexOf('-flags') + 1]).toBe('+cgop');
    }
  });

  it('最終匯出交付（deliveryVideoEncoderArgs）維持標準目標碼率與標準壓縮，絕不被 Proxy 全 I 參數污染', () => {
    const deliveryArgs = deliveryVideoEncoderArgs('libx264', 8000);
    // 匯出必須使用標準指定碼率與緩衝
    expect(deliveryArgs).toContain('-b:v');
    expect(deliveryArgs[deliveryArgs.indexOf('-b:v') + 1]).toBe('8000k');
    expect(deliveryArgs).toContain('-maxrate');
    expect(deliveryArgs[deliveryArgs.indexOf('-maxrate') + 1]).toBe('12000k');
    expect(deliveryArgs[deliveryArgs.indexOf('-preset') + 1]).toBe('medium');
    expect(deliveryArgs[deliveryArgs.indexOf('-profile:v') + 1]).toBe('high');

    // 匯出不應被強制塞入全 I 幀 GOP=1，以維持合理的成品體積
    expect(deliveryArgs).not.toContain('-g');
  });
});
