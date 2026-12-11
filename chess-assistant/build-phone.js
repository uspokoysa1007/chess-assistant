/**
 * Скрипт сборки мобильной версии Chess Assistant (v3.0 • Mobile Lightspeed + WASM Turbo)
 * Переключает единую кодовую базу в режим IS_MOBILE_BUILD = true,
 * оптимизирует стили под сенсорный экран, упаковывает в chess-assistant_phone.xpi
 * и синхронизирует файл скачивания в site/downloads/chess-assistant_phone.xpi.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { packDirectoryToXpi } = require('../scripts/pack-xpi');

global.self = global;

const ROOT_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'chess-assistant');
const PHONE_DIR = path.join(ROOT_DIR, 'chess-assistant_phone');
const XPI_PATH = path.join(PHONE_DIR, 'chess-assistant_phone.xpi');
const SITE_DOWNLOAD_PATH = path.join(ROOT_DIR, 'site', 'downloads', 'chess-assistant_phone.xpi');
const TSCONFIG_PATH = path.join(ROOT_DIR, 'tsconfig.json');

const srcManifest = JSON.parse(fs.readFileSync(path.join(SRC_DIR, 'manifest.json'), 'utf8'));
const buildVersion = srcManifest.version || '3.0';

console.log(`⚡ [Phone Build] Сборка мобильной версии Chess Assistant v${buildVersion}...`);
console.log('🔷 [Phone Build] Компиляция TypeScript (tsc)...');
const tscBin = path.join(ROOT_DIR, 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tscBin, '-p', TSCONFIG_PATH], { stdio: 'inherit' });

// 1. Очистка и создание структуры
if (fs.existsSync(PHONE_DIR)) {
  fs.rmSync(PHONE_DIR, { recursive: true, force: true });
}
fs.mkdirSync(path.join(PHONE_DIR, 'icons'), { recursive: true });
fs.mkdirSync(path.join(PHONE_DIR, 'background'), { recursive: true });
fs.mkdirSync(path.join(PHONE_DIR, 'content'), { recursive: true });

// 2. Иконка
fs.copyFileSync(path.join(SRC_DIR, 'icons', 'pawn.svg'), path.join(PHONE_DIR, 'icons', 'pawn.svg'));

function escapeAndMinifyJson(obj) {
  const jsonStr = JSON.stringify(obj);
  return jsonStr.replace(/[\u007f-\uffff]/g, (c) => {
    return '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4);
  });
}

// 3. manifest.json
const manifest = {
  manifest_version: 3,
  name: 'Шахматный Помощник (Mobile)',
  version: buildVersion,
  description: 'Мобильный шахматный плагин со Stockfish 19 WASM Lite • ChessCom is bloat',
  permissions: ['activeTab'],
  action: {
    default_icon: 'icons/pawn.svg',
    default_title: 'Шахматный Помощник (Mobile)'
  },
  icons: {
    '48': 'icons/pawn.svg',
    '96': 'icons/pawn.svg'
  },
  browser_specific_settings: {
    gecko: {
      id: '{f79148d2-5b32-41eb-8903-4e2b056e1875}',
      strict_min_version: '109.0'
    }
  },
  content_security_policy: {
    extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';"
  },
  background: {
    scripts: ['background/opening-book.js', 'background/background.js']
  },
  content_scripts: [
    {
      matches: ['*://*.chess.com/*', '*://lichess.org/*', '*://*.lichess.org/*'],
      js: ['content/content.js'],
      css: ['content/overlay.css'],
      run_at: 'document_idle'
    }
  ]
};

fs.writeFileSync(path.join(PHONE_DIR, 'manifest.json'), escapeAndMinifyJson(manifest), 'utf8');

// 4. overlay.css: базовые стили без blur + адаптивные мобильные переопределения
const mobileCssOverrides = `
#chess-canvas-overlay {
  transform: translateZ(0) !important;
  will-change: transform !important;
}
#chess-assistant-widget {
  background: #0a0a0a !important;
  bottom: max(10px, env(safe-area-inset-bottom, 10px));
  right: max(10px, env(safe-area-inset-right, 10px));
  width: min(320px, calc(100vw - 20px)) !important;
  max-height: min(75vh, calc(100dvh - 70px)) !important;
  box-sizing: border-box !important;
  padding: 8px 10px !important;
  border-radius: 14px !important;
  touch-action: pan-y !important;
  z-index: 10000000 !important;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.85) !important;
}
#chess-assistant-widget .widget-body {
  touch-action: pan-y !important;
  -webkit-overflow-scrolling: touch !important;
}
#chess-assistant-widget.minimized {
  width: auto !important;
  max-width: calc(100vw - 20px) !important;
  padding: 6px 14px !important;
  border-radius: 999px !important;
  cursor: pointer !important;
  touch-action: none !important;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.16), 0 4px 16px rgba(0, 0, 0, 0.85) !important;
}
#chess-assistant-widget .widget-drag-handle {
  width: 44px !important;
  height: 5px !important;
  background: rgba(255, 255, 255, 0.28) !important;
  border-radius: 3px !important;
  margin: 0 auto 6px auto !important;
}
#chess-assistant-widget .widget-drag-handle:active {
  background: rgba(255, 255, 255, 0.6) !important;
}
#chess-assistant-widget .widget-corner-grip {
  width: 26px !important;
  height: 26px !important;
  opacity: 0.6 !important;
}
#chess-assistant-widget .widget-header,
#chess-assistant-widget .settings-panel-header {
  cursor: grab !important;
  touch-action: none !important;
}
#chess-assistant-widget .widget-header:active,
#chess-assistant-widget .settings-panel-header:active {
  cursor: grabbing !important;
}
#chess-assistant-widget .speed-modes-grid {
  grid-template-columns: repeat(3, 1fr) !important;
}
#chess-assistant-widget .chess-row button,
#chess-assistant-widget .btn-speed-pill,
#chess-assistant-widget .btn-style-pill {
  min-height: 36px !important;
  display: flex !important;
  align-items: center !important;
  justify-content: center !important;
  font-size: 11px !important;
  touch-action: manipulation !important;
  box-sizing: border-box !important;
}
#chess-assistant-widget .btn-speed-pill {
  font-size: 9.5px !important;
  padding: 4px 3px !important;
  white-space: normal !important;
  line-height: 1.15 !important;
  overflow: visible !important;
  text-overflow: clip !important;
}
#chess-assistant-widget .btn-legit-pill {
  justify-content: space-between !important;
  padding: 6px 10px !important;
  gap: 8px !important;
}
#chess-assistant-widget .btn-settings,
#chess-assistant-widget .btn-minimize,
#chess-assistant-widget .btn-panel-close {
  min-width: 28px !important;
  min-height: 28px !important;
  display: inline-flex !important;
  align-items: center !important;
  justify-content: center !important;
  flex: none !important;
}
#chess-assistant-widget .chess-toggle-label {
  padding: 5px 0 !important;
  font-size: 11.5px !important;
  touch-action: manipulation !important;
}
#chess-assistant-widget .chess-toggle-label input[type="checkbox"] {
  width: 17px !important;
  height: 17px !important;
}
`;

function minifyCss(css) {
  const strings = [];
  const protectedCss = css.replace(/(["'])(?:\\.|(?!\1)[^\\\r\n])*\1|\/\*[\s\S]*?\*\//g, (match, quote) => {
    if (!quote) return '';
    const idx = strings.length;
    strings.push(match);
    return `__CSS_STR_${idx}__`;
  });

  const minified = protectedCss
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}>~;,])\s*/g, '$1')
    .replace(/:\s+/g, ':')
    .replace(/;}/g, '}')
    .trim();

  return minified.replace(/__CSS_STR_(\d+)__/g, (_, idx) => strings[Number(idx)]);
}

let css = fs.readFileSync(path.join(SRC_DIR, 'content', 'overlay.css'), 'utf8');
css = css.replace(/(?:-webkit-)?backdrop-filter\s*:[^;{}]+;?/gi, '');
css = minifyCss(css + '\n' + mobileCssOverrides);
fs.writeFileSync(path.join(PHONE_DIR, 'content', 'overlay.css'), css, 'utf8');

// 5. Активация флага IS_MOBILE_BUILD = true в background.js и content.js
function enableMobileFlag(sourceCode, label) {
  const target = 'const IS_MOBILE_BUILD = false;';
  if (!sourceCode.includes(target)) {
    throw new Error(`[Phone Build] Не найден флаг "${target}" в ${label}!`);
  }
  return sourceCode.replace(target, 'const IS_MOBILE_BUILD = true;');
}

const bgCode = enableMobileFlag(
  fs.readFileSync(path.join(SRC_DIR, 'background', 'background.js'), 'utf8'),
  'background/background.js'
);
const contentCode = enableMobileFlag(
  fs.readFileSync(path.join(SRC_DIR, 'content', 'content.js'), 'utf8'),
  'content/content.js'
);

// 6. Обфускация
const obfuscatorPath = path.resolve(ROOT_DIR, 'scripts/obfuscator.bundle.js');
if (!fs.existsSync(obfuscatorPath)) {
  throw new Error(`Не найден обфускатор: ${obfuscatorPath}`);
}
const Obfuscator = require(obfuscatorPath);

const obfOptions = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.75,
  numbersToExpressions: true,
  simplify: true,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.8,
  splitStrings: true,
  splitStringsChunkLength: 8,
  identifierNamesGenerator: 'hexadecimal',
  transformObjectKeys: true,
  renameGlobals: false
};

console.log('⚙️ [Phone Build] Обфускация opening-book.js...');
const bookJsRaw = fs.readFileSync(path.join(SRC_DIR, 'background', 'opening-book.js'), 'utf8');
const obfBookJs = Obfuscator.obfuscate(bookJsRaw, obfOptions).getObfuscatedCode();
fs.writeFileSync(path.join(PHONE_DIR, 'background', 'opening-book.js'), obfBookJs, 'utf8');

console.log('⚙️ [Phone Build] Обфускация background.js...');
const obfBg = Obfuscator.obfuscate(bgCode, obfOptions).getObfuscatedCode();
fs.writeFileSync(path.join(PHONE_DIR, 'background', 'background.js'), obfBg, 'utf8');

console.log('⚙️ [Phone Build] Обфускация content.js...');
const obfContent = Obfuscator.obfuscate(contentCode, obfOptions).getObfuscatedCode();
fs.writeFileSync(path.join(PHONE_DIR, 'content', 'content.js'), obfContent, 'utf8');

// 7. Копирование файлов Stockfish 19 WASM Lite (1.8 MB) и облегчённой дебютной базы
console.log('📦 [Phone Build] Копирование Stockfish 19 WASM Lite...');
fs.copyFileSync(path.join(SRC_DIR, 'background', 'stockfish-19.js'), path.join(PHONE_DIR, 'background', 'stockfish-19.js'));
fs.copyFileSync(path.join(SRC_DIR, 'background', 'stockfish-19.wasm'), path.join(PHONE_DIR, 'background', 'stockfish-19.wasm'));

const mobileBookSrc = path.join(ROOT_DIR, 'scripts', 'books', 'book-mobile.bin');
if (!fs.existsSync(mobileBookSrc)) {
  throw new Error(`Не найдена мобильная дебютная база: ${mobileBookSrc}`);
}
console.log('📖 [Phone Build] Копирование background/book.bin (mobile)...');
fs.copyFileSync(mobileBookSrc, path.join(PHONE_DIR, 'background', 'book.bin'));

// 8. Упаковка в chess-assistant_phone.xpi и синхронизация с сайтом
console.log('📦 [Phone Build] Упаковка в chess-assistant_phone.xpi...');
packDirectoryToXpi(PHONE_DIR, XPI_PATH, { excludeExt: '.xpi' });

fs.mkdirSync(path.dirname(SITE_DOWNLOAD_PATH), { recursive: true });
fs.copyFileSync(XPI_PATH, SITE_DOWNLOAD_PATH);
console.log(`🔄 [Phone Build] Скопирован в site/downloads/chess-assistant_phone.xpi`);

const sizeMb = (fs.statSync(XPI_PATH).size / 1024 / 1024).toFixed(2);
console.log(`🎉 [Phone Build] chess-assistant_phone.xpi готов! Размер: ${sizeMb} MB`);
