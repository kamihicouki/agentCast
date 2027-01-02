import { build } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.resolve(rootDir, 'dist/chrome-mv3');
const isWatch = process.argv.includes('--watch');
const buildTarget = process.env.BUILD_TARGET === 'production' ? 'production' : 'main';
const isPersonalMain = buildTarget === 'main';

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

/**
 * Generate a crisp, zero-dependency, 4x4 supersampled PNG icon adhering to `rams-braun-ui`:
 * - Full-bleed matte warm charcoal (#221F1A) chassis with subtle 8% corner radius so the icon
 *   reads at maximum visual size in the Chrome toolbar and chrome://extensions.
 * - Bold warm off-white (#F2EFE9) broadcast arc & mast + single Braun signal-orange (#E8501E)
 *   indicator core (zero gradients, zero shadows, flat mechanical geometry).
 */
function createBroadcastIconPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const cx = size / 2;
  const cy = size * 0.52;
  const halfExtent = size / 2;
  const cornerRadius = size * 0.08;

  const dotR = size * 0.165;
  const ringR = size * 0.355;
  const ringHalfStroke = size * 0.052;
  const stemHalfWidth = size * 0.052;
  const stemTop = cy + dotR + size * 0.065;
  const stemBottom = size * 0.875;

  // Background #221F1A, ring/stem #F2EFE9, Braun orange core #E8501E
  const BG = [0x22, 0x1f, 0x1a];
  const FG = [0xf2, 0xef, 0xe9];
  const ACCENT = [0xe8, 0x50, 0x1e];
  const SUB = 4; // 4x4 supersampling (16 samples/px) for crisp curves at 16px..128px

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // PNG filter type 0 (None)
    for (let x = 0; x < size; x++) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;

      for (let sy = 0; sy < SUB; sy++) {
        const py = y + (sy + 0.5) / SUB;
        for (let sx = 0; sx < SUB; sx++) {
          const px = x + (sx + 0.5) / SUB;

          // Full-bleed rounded square mask
          const dx = Math.abs(px - halfExtent);
          const dy = Math.abs(py - halfExtent);
          const qx = Math.max(dx - (halfExtent - cornerRadius), 0);
          const qy = Math.max(dy - (halfExtent - cornerRadius), 0);
          if (Math.hypot(qx, qy) > cornerRadius) {
            continue;
          }

          let col = BG;
          const vx = px - cx;
          const vy = py - cy;
          const dist = Math.hypot(vx, vy);
          const angle = Math.atan2(vy, vx); // -PI..PI (down is +PI/2)

          // Broadcast upper 250-degree arc (leaves clean 110-degree bottom opening around +PI/2)
          const inBroadcastArc = angle <= Math.PI * 0.19 || angle >= Math.PI * 0.81;

          if (dist <= dotR) {
            col = ACCENT;
          } else if (inBroadcastArc && Math.abs(dist - ringR) <= ringHalfStroke) {
            col = FG;
          } else if (
            Math.abs(vx) <= stemHalfWidth &&
            py >= stemTop &&
            py <= stemBottom
          ) {
            col = FG;
          }

          rSum += col[0];
          gSum += col[1];
          bSum += col[2];
          aSum += 1;
        }
      }

      const outIdx = rowStart + 1 + x * 4;
      if (aSum === 0) {
        raw[outIdx] = 0;
        raw[outIdx + 1] = 0;
        raw[outIdx + 2] = 0;
        raw[outIdx + 3] = 0;
      } else {
        raw[outIdx] = Math.round(rSum / aSum);
        raw[outIdx + 1] = Math.round(gSum / aSum);
        raw[outIdx + 2] = Math.round(bSum / aSum);
        raw[outIdx + 3] = Math.round((aSum / (SUB * SUB)) * 255);
      }
    }
  }

  function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE( zlib.crc32(crcInput) >>> 0, 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function generateManifest() {
  const basePermissions = [
    'storage',
    'unlimitedStorage',
    'sidePanel',
    'offscreen',
    'alarms',
    'tabs',
    'tabGroups',
    'scripting',
    ...(isPersonalMain ? ['activeTab'] : []),
  ];

  const mainContentMatches = [
    'https://x.com/*',
    'https://twitter.com/*',
    'https://note.com/*',
    'https://zenn.dev/*',
    'https://news.yahoo.co.jp/*',
    'https://news.google.com/*',
  ];

  const manifest = {
    manifest_version: 3,
    name: isPersonalMain ? 'agentCast (Personal Dev)' : 'agentCast — Personal Podcast Reader',
    version: pkg.version,
    description:
      'フォロー中のSNS・ニュース・技術記事を自身のブラウザセッションで読み取り、2人掛け合いの個人用ラジオ番組に編成して再生するChrome拡張機能。',
    permissions: basePermissions,
    ...(isPersonalMain
      ? {
          host_permissions: ['<all_urls>'],
        }
      : {
          host_permissions: [
            'https://generativelanguage.googleapis.com/*',
            'https://api.openai.com/*',
          ],
          optional_host_permissions: ['https://*/*'],
        }),
    background: {
      service_worker: 'background.js',
      type: 'module',
    },
    side_panel: {
      default_path: 'sidepanel.html',
    },
    action: {
      default_title: 'agentCast プレイヤーを開く',
      default_icon: {
        16: 'icons/icon-16.png',
        32: 'icons/icon-32.png',
        48: 'icons/icon-48.png',
        128: 'icons/icon-128.png',
      },
    },
    icons: {
      16: 'icons/icon-16.png',
      32: 'icons/icon-32.png',
      48: 'icons/icon-48.png',
      128: 'icons/icon-128.png',
    },
    content_scripts: isPersonalMain
      ? [
          {
            matches: mainContentMatches,
            js: ['content.js'],
            run_at: 'document_idle',
          },
        ]
      : [],
    ...(isPersonalMain
      ? {
          web_accessible_resources: [
            {
              resources: ['build-meta.json'],
              matches: ['<all_urls>'],
            },
          ],
        }
      : {}),
  };

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

function writeBuildMeta(buildId) {
  const hash = crypto.createHash('sha1');
  for (const file of ['manifest.json', 'background.js', 'content.js', 'sidepanel.html', 'deepdive.html', 'offscreen.html', 'help.html']) {
    const p = path.join(outDir, file);
    if (fs.existsSync(p)) {
      hash.update(fs.readFileSync(p));
    }
  }
  const assetsDir = path.join(outDir, 'assets');
  if (fs.existsSync(assetsDir)) {
    for (const f of fs.readdirSync(assetsDir).sort()) {
      hash.update(fs.readFileSync(path.join(assetsDir, f)));
    }
  }

  const contentHash = hash.digest('hex').slice(0, 12);
  const builtAt = new Date().toISOString();
  const buildMeta = {
    buildId,
    contentHash,
    builtAt,
    target: buildTarget,
    version: pkg.version,
  };
  fs.writeFileSync(path.join(outDir, 'build-meta.json'), JSON.stringify(buildMeta, null, 2));
  return buildMeta;
}

function writeIcons() {
  const iconsDir = path.join(outDir, 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    fs.writeFileSync(path.join(iconsDir, `icon-${size}.png`), createBroadcastIconPng(size));
  }
}

async function buildOnce() {
  const t0 = Date.now();
  const buildId = `${pkg.version}-${t0}`;
  const sharedDefine = {
    __AGENTCAST_TARGET__: JSON.stringify(buildTarget),
    __DEV_AUTO_RELOAD__: JSON.stringify(isPersonalMain),
    __AGENTCAST_BUILD_ID__: JSON.stringify(buildId),
    __AGENTCAST_VERSION__: JSON.stringify(pkg.version),
  };

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Multi-page HTML entries: sidepanel.html + offscreen.html + help.html (deterministic asset names for Drive sync!)
  await build({
    root: rootDir,
    configFile: false,
    logLevel: 'warn',
    plugins: [react()],
    define: sharedDefine,
    build: {
      outDir,
      emptyOutDir: false,
      sourcemap: false,
      target: 'es2022',
      rollupOptions: {
        input: {
          sidepanel: path.resolve(rootDir, 'sidepanel.html'),
          deepdive: path.resolve(rootDir, 'deepdive.html'),
          offscreen: path.resolve(rootDir, 'offscreen.html'),
          help: path.resolve(rootDir, 'help.html'),
        },
        output: {
          entryFileNames: 'assets/[name].js',
          chunkFileNames: 'assets/[name].js',
          assetFileNames: 'assets/[name][extname]',
        },
      },
    },
  });

  // 2. Background Service Worker (minified ES module + vendor chunk for fast MV3 module loading)
  await build({
    root: rootDir,
    configFile: false,
    logLevel: 'warn',
    define: sharedDefine,
    build: {
      outDir,
      emptyOutDir: false,
      sourcemap: false,
      minify: 'esbuild',
      target: 'es2022',
      rollupOptions: {
        input: {
          background: path.resolve(rootDir, 'src/entrypoints/background/index.ts'),
        },
        output: {
          format: 'es',
          entryFileNames: 'background.js',
          chunkFileNames: 'assets/[name].js',
          manualChunks(id) {
            if (id.includes('node_modules')) {
              return 'bg-vendor';
            }
            if (id.includes('web-llm-bridge') || id.includes('auto-publish') || id.includes('deep-dive')) {
              return 'bg-bridge';
            }
            return undefined;
          },
        },
      },
    },
  });

  // 3. Content Script (single self-contained IIFE bundle for MV3 content_scripts & chrome.scripting.executeScript)
  await build({
    root: rootDir,
    configFile: false,
    logLevel: 'warn',
    define: sharedDefine,
    build: {
      outDir,
      emptyOutDir: false,
      sourcemap: false,
      target: 'es2022',
      lib: {
        entry: path.resolve(rootDir, 'src/entrypoints/content/index.ts'),
        name: 'AgentCastContentScript',
        formats: ['iife'],
        fileName: () => 'content.js',
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });

  writeIcons();
  generateManifest();
  const meta = writeBuildMeta(buildId);
  if (buildTarget === 'main') {
    const distMainDir = path.resolve(rootDir, 'dist/main');
    fs.rmSync(distMainDir, { recursive: true, force: true });
    fs.cpSync(outDir, distMainDir, { recursive: true });
  }
  console.log(
    `[agentCast] Built (${buildTarget}) -> dist/chrome-mv3${buildTarget === 'main' ? ' & dist/main' : ''} in ${Date.now() - t0}ms [buildId=${meta.buildId}]`
  );
}

await buildOnce();

if (isWatch) {
  console.log('[agentCast] Watching src/ for changes (Chrome extension will auto-reload via build-meta.json)...');
  let timer = null;
  let building = false;
  let queued = false;

  const triggerRebuild = async (changedPath) => {
    if (building) {
      queued = true;
      return;
    }
    building = true;
    try {
      console.log(`[agentCast] Change detected: ${changedPath}`);
      await buildOnce();
    } catch (err) {
      console.error('[agentCast] Build failed:', err);
    } finally {
      building = false;
      if (queued) {
        queued = false;
        void triggerRebuild('queued changes');
      }
    }
  };

  for (const watchTarget of ['src', 'sidepanel.html', 'deepdive.html', 'offscreen.html', 'help.html']) {
    const absTarget = path.join(rootDir, watchTarget);
    if (!fs.existsSync(absTarget)) continue;
    fs.watch(absTarget, { recursive: fs.statSync(absTarget).isDirectory() }, (_event, filename) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void triggerRebuild(filename || watchTarget);
      }, 180);
    });
  }
}
