import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { describe, expect, it } from 'vitest';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const discTools = JSON.parse(readFileSync(new URL('../electron/disc-tools.json', import.meta.url), 'utf8'));
const retiredOcrFiles = ['screen-text-worker.py', 'ocr-requirements.txt'];
const electronSourceFilter = ['**/*', '!ffmpeg/**',
  '!card-vision/**', '!frame-ocr/paddle/**', '!mpv/**', '!disc/**'];
const ortBrowserExclusions = packageJson.build.win.files.filter(rule => typeof rule === 'string' && rule.startsWith('!'));

it('本機離線 PP-OCRv5 + OpenCV 引擎在封裝外載入 ONNX 模型、字典與授權聲明，不含已淘汰的 Tesseract', () => {
  expect(packageJson.build.asarUnpack).toEqual(expect.arrayContaining([
    'electron/frame-text-paddle.js',
    'electron/vision-opencv-ops.js',
    'electron/gpu-vision-host.html',
  ]));
  expect(packageJson.build.asarUnpack).not.toContain('electron/frame-text-worker.js');
  const resourceDestinations = packageJson.build.extraResources.map(item => item.to);
  expect(resourceDestinations).toEqual(expect.arrayContaining([
    'frame-ocr/THIRD_PARTY_NOTICES.txt',
    'frame-ocr/paddle',
  ]));
  expect(resourceDestinations).not.toContain('frame-ocr/tesseract.js-core');
  expect(resourceDestinations).not.toContain('frame-ocr/@tesseract.js-data');
  expect(resourceDestinations).not.toContain('frame-ocr/scripts');
});

it('ORT 僅剔除 Vite 已內嵌的瀏覽器發行檔、外部後端副本與 source maps，且實際相依的 WebGPU/Node WASM 全數保留並解包', () => {
  expect(ortBrowserExclusions.every(rule => rule.startsWith('!node_modules/onnxruntime-web/dist/'))).toBe(true);
  const excluded = file => ortBrowserExclusions.some(rule => path.posix.matchesGlob(file, rule.slice(1)));
  const ortDist = 'node_modules/onnxruntime-web/dist/';
  for (const artifact of ['ort.node.min.js.map', 'ort.webgl.min.js', 'ort.webgpu.bundle.min.mjs',
    'ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm', 'ort-wasm-simd-threaded.jspi.wasm']) {
    expect(excluded(ortDist + artifact), artifact).toBe(true);
  }
  const requiredArtifacts = new Set([
    'ort.node.min.js',
    'ort.webgpu.min.js',
    'ort-wasm-simd-threaded.mjs',
    'ort-wasm-simd-threaded.wasm',
    'ort-wasm-simd-threaded.asyncify.mjs',
    'ort-wasm-simd-threaded.asyncify.wasm',
  ]);
  // 動態掃描 ort.webgpu.min.js 與 ort.node.min.js 實際引用的 .mjs/.wasm 閉包，防止升級 ORT 時漏包導致封裝版退回 CPU
  const distDir = fileURLToPath(new URL('../node_modules/onnxruntime-web/dist/', import.meta.url));
  const queue = ['ort.webgpu.min.js', 'ort.node.min.js'];
  while (queue.length > 0) {
    const file = queue.shift();
    if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue;
    const src = readFileSync(path.join(distDir, file), 'utf8');
    for (const ref of src.match(/ort-wasm[a-z0-9._-]+\.(?:mjs|wasm)/gi) || []) {
      if (!requiredArtifacts.has(ref)) {
        requiredArtifacts.add(ref);
        queue.push(ref);
      }
    }
  }
  for (const artifact of requiredArtifacts) {
    expect(excluded(ortDist + artifact), `${artifact} 不可被排除`).toBe(false);
    expect(packageJson.build.asarUnpack, `${artifact} 必須列入 asarUnpack`).toContain(ortDist + artifact);
  }
  for (const platform of ['win', 'mac']) expect(packageJson.build[platform].files).toContain('dist/**/*');
});

it('桌面安裝包只將目前平台的 Rust 辨識執行檔與授權文字複製到 resources/card-vision', () => {
  expect(packageJson.build.extraResources).toContainEqual({
    from: 'electron/card-vision/bin/${platform}-${arch}',
    to: 'card-vision',
    filter: ['subtool-card-vision', 'subtool-card-vision.exe', 'THIRD_PARTY_NOTICES.txt', 'RUST_STANDARD_LIBRARY_NOTICES.html'],
  });
  expect(packageJson.build.extraResources.some(resource => resource.to === 'ocr')).toBe(false);
  for (const platform of ['win', 'mac']) {
    const electronFiles = packageJson.build[platform].files.find(item => item.from === 'electron');
    expect(electronFiles.filter).toContain('!card-vision/**');
  }
  const root = fileURLToPath(new URL('../', import.meta.url));
  for (const file of retiredOcrFiles) {
    expect(existsSync(path.join(root, 'electron', file))).toBe(false);
  }
});

it('兩平台封裝前皆重新建置 Rust 辨識核心，避免打入過期執行檔', () => {
  expect(packageJson.scripts['native:prepare:card-vision']).toBe('node scripts/release/build-card-vision.js');
  expect(packageJson.scripts.predist).toContain('npm run native:prepare:card-vision');
  expect(packageJson.scripts['dist:mac:test']).toContain('npm run native:prepare:card-vision');
  expect(packageJson.scripts['test:card-vision']).toBe('cargo test --manifest-path electron/card-vision/Cargo.toml --locked');
});

describe('Windows 安裝檔設定', () => {
  it('獨立 Node watchdog 的本機 require 相依閉包全部解包，避免只在開發環境可載入', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const visited = new Set();
    const visit = relativePath => {
      if (visited.has(relativePath)) return;
      visited.add(relativePath);
      expect(packageJson.build.asarUnpack, `${relativePath} 必須可由獨立 Node 載入`).toContain(relativePath);
      const filename = path.join(root, relativePath);
      if (relativePath.endsWith('.json')) return;
      const ast = parse(readFileSync(filename, 'utf8'), { ecmaVersion: 'latest', sourceType: 'script' });
      const walk = node => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'CallExpression' && node.callee?.name === 'require') {
          const requested = node.arguments[0]?.value;
          if (typeof requested === 'string' && requested.startsWith('.')) {
            const base = path.resolve(path.dirname(filename), requested);
            const resolved = [base, `${base}.js`, `${base}.cjs`, `${base}.json`].find(existsSync);
            expect(resolved, `${relativePath} 的 ${requested} 必須存在`).toBeTruthy();
            visit(path.relative(root, resolved).replaceAll('\\', '/'));
          }
        }
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) value.forEach(walk);
          else if (value && typeof value === 'object') walk(value);
        }
      };
      walk(ast);
    };
    visit('electron/export-watchdog.js');
  });
  it('航空輸出 watchdog 可從 unpacked 位置載入全部收尾相依', () => {
    expect(packageJson.build.asarUnpack).toContain('electron/owned-output-handle.js');
    expect(packageJson.build.asarUnpack).toContain('electron/airline-output.js');
    expect(packageJson.build.asarUnpack).toContain('electron/airline-transport.js');
    expect(packageJson.build.asarUnpack).toContain('electron/airline-encoding.js');
    expect(packageJson.build.asarUnpack).toContain('shared/delivery-formats.cjs');
  });
  it('光碟合成模組與工具可由獨立 watchdog 載入', () => {
    expect(packageJson.build.asarUnpack).toContain('electron/disc-authoring.js');
    expect(packageJson.build.asarUnpack).toContain('electron/disc/**');
    expect(packageJson.scripts['native:prepare:disc']).toContain('prepare-windows-disc-tools.js');
  });
  it('watchdog 的 MOD-FHD 封裝收尾模組必須能由獨立 Node 程序載入', () => {
    expect(packageJson.build.asarUnpack).toContain('electron/mod-fhd-transport.js');
  });
  it('預設採每台電腦安裝，讓正式程式落在 Program Files', () => {
    expect(packageJson.build.win.target).toBe('nsis');
    expect(packageJson.build.nsis.perMachine).toBe(true);
    expect(packageJson.build.nsis.allowToChangeInstallationDirectory).toBe(true);
  });

  it('發版前會檢查捷徑與解除安裝資訊沒有指向原始碼目錄', () => {
    expect(packageJson.scripts['release:verify-install']).toContain('verify-release-install.ps1');
  });

  it('既有 dist 指令明確維持 Windows x64，不會在 Mac 上產生未簽署的正式感產物', () => {
    expect(packageJson.scripts.predist).toContain('--platform win32 --arch x64');
    expect(packageJson.scripts.dist).toContain('electron-builder --win --x64');
  });

  it('Windows 產物只收 x64 原生工具，不夾帶 Mac build 留下的 arm64 檔', () => {
    expect(packageJson.build.win.files).toEqual([
      'dist/**/*',
      'shared/**/*.cjs',
      ...ortBrowserExclusions,
      {
        from: 'electron',
        to: 'electron',
        filter: electronSourceFilter,
      },
      {
        from: 'electron/ffmpeg',
        to: 'electron/ffmpeg',
        filter: ['ffmpeg.exe', 'ffprobe.exe'],
      },
      {
        from: 'electron/mpv',
        to: 'electron/mpv',
        filter: ['mpv.exe', 'd3dcompiler_43.dll'],
      },
      { from: 'electron/disc', to: 'electron/disc', filter: discTools.files.map(file => file.name) },
    ]);
  });
});

describe('Apple Silicon 安裝檔設定', () => {
  it('僅產生單一 arm64 DMG 安裝映像，與 Windows 單一安裝檔一致', () => {
    expect(packageJson.build.mac.target).toEqual([
      { target: 'dmg', arch: ['arm64'] },
    ]);
    expect(packageJson.build.mac.category).toBe('public.app-category.video');
  });

  it('Mac 產物只收 darwin-arm64 工具，不夾帶搬移資料夾中的 Windows exe/mpv', () => {
    expect(packageJson.build.files).toBeUndefined();
    expect(packageJson.build.mac.files).toEqual([
      'dist/**/*',
      'shared/**/*.cjs',
      ...ortBrowserExclusions,
      {
        from: 'electron',
        to: 'electron',
        filter: electronSourceFilter,
      },
      {
        from: 'electron/ffmpeg/darwin-arm64',
        to: 'electron/ffmpeg/darwin-arm64',
        filter: ['**/*'],
      },
    ]);
  });

  it('正式版與測試版 Mac 建置皆先準備靜態 arm64 工具，測試版採 ad-hoc 簽章避免 Apple Silicon 損毀警示', () => {
    expect(packageJson.scripts['native:prepare:mac']).toBe(
      'node scripts/release/prepare-macos-native-binaries.js',
    );
    expect(packageJson.scripts['dist:mac']).toContain('npm run native:prepare:mac');
    expect(packageJson.scripts['dist:mac']).toContain('electron-builder --mac --arm64');
    expect(packageJson.scripts['dist:mac']).not.toContain('mac.identity=');
    expect(packageJson.scripts['dist:mac:test']).toContain('npm run native:prepare:mac');
    expect(packageJson.scripts['dist:mac:test']).toContain('electron-builder --mac --arm64');
    expect(packageJson.scripts['dist:mac:test']).toContain('mac.identity=-');
    expect(packageJson.scripts['release:verify-mac']).toBe('node scripts/release/verify-macos-bundle.js');
    expect(packageJson.build.mac.hardenedRuntime).toBe(true);
    expect(packageJson.build.mac.binaries).toEqual([
      'Contents/Resources/card-vision/subtool-card-vision',
      'Contents/Resources/app.asar.unpacked/electron/ffmpeg/darwin-arm64/ffmpeg',
      'Contents/Resources/app.asar.unpacked/electron/ffmpeg/darwin-arm64/ffprobe',
    ]);
    expect(packageJson.devDependencies['ffmpeg-static']).toBe('5.3.0');
    expect(packageJson.devDependencies['@derhuerst/ffprobe-static']).toBe('5.3.0');
  });
});

/* shared/ 必須進安裝檔。

   主程序在啟動時就 `require('../shared/*.cjs')`（electron/media-intake-runtime.js、
   electron/export-plan.js）。這個資料夾若沒被打包，開發機上完全正常——
   `npm run electron` 讀的是原始碼樹——但**安裝版一開就死**，而且是在
   任何 UI 出現之前。這正是 §0.6「有產出不等於對」與 v4.27 那次
   「打包後才壞」的形狀。

   這支測試守的是設定；真的有沒有進 asar 仍須 `npm run dist` 後實際安裝確認
   （AGENTS.md §4）。 */
describe('shared/ 跨行程共用模組的打包', () => {
  const SHARED = new URL('../shared/', import.meta.url);

  it('兩個平台的 files 都收了 shared/**/*.cjs', () => {
    expect(packageJson.build.win.files).toContain('shared/**/*.cjs');
    expect(packageJson.build.mac.files).toContain('shared/**/*.cjs');
  });

  it('shared/ 底下的實作一律是 .cjs（.js 會被 glob 漏掉而不進安裝檔）', () => {
    const stray = readdirSync(SHARED).filter(f => f.endsWith('.js'));
    // .md 之類的說明檔不算實作，不需要進安裝檔
    expect(stray, `這些檔案不會被 shared/**/*.cjs 收進安裝檔：${stray.join(', ')}`).toEqual([]);
  });

  /* shared/ 的每一支都必須零相依。
     eslint 擋得下 process／Buffer（沒給 node globals），但擋不下 require——
     `sourceType: 'commonjs'` 讓 require 成為已知全域。而這些檔案會被 Vite
     打包進 renderer，一旦 require 了 node 內建模組，**瀏覽器端才會爆**，
     桌面版完全正常。這條補上那個缺口。 */
  it('每一支 shared/*.cjs 都零相依（會被打包進 renderer，不可 require）', () => {
    const files = readdirSync(SHARED).filter(f => f.endsWith('.cjs'));
    expect(files.length, 'shared/ 是空的＝這條測試變成空轉').toBeGreaterThan(0);
    for (const name of files) {
      const src = readFileSync(new URL(name, SHARED), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(src, `shared/${name} 不可 require 任何東西`).not.toMatch(/\brequire\s*\(/);
    }
  });
});
