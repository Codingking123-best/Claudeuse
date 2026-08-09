// Browser smoke test: drives the real page in Chromium to check that the
// modules load, the demo ROM boots and renders, the touch pad produces
// controller input, and the layout works in portrait and landscape.
//
// Playwright is not a dependency of this project — the test resolves it from
// wherever it happens to be installed and skips if it is not there.
//
//   node tests/browser.mjs [--headed] [--out DIR]

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8137 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;

const args = process.argv.slice(2);
const headed = args.includes('--headed');
const outIndex = args.indexOf('--out');
const OUT = outIndex >= 0 ? args[outIndex + 1] : join(ROOT, 'screenshots');

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [
    'playwright',
    '/opt/node22/lib/node_modules/playwright',
    '/usr/lib/node_modules/playwright',
    '/usr/local/lib/node_modules/playwright',
  ];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch { /* try the next one */ }
  }
  return null;
}

const playwright = loadPlaywright();
if (!playwright) {
  console.log('playwright not found — skipping the browser smoke test');
  process.exit(0);
}

/** Wait for any toast to fade, so screenshots show the resting UI. */
async function settle(target) {
  await target.waitForFunction(() => {
    const toast = document.getElementById('toast');
    return !toast || !toast.classList.contains('is-visible');
  }, null, { timeout: 5000 }).catch(() => {});
  await target.waitForTimeout(250);
}

const failures = [];
function check(condition, description) {
  if (condition) {
    console.log(`  ok   ${description}`);
  } else {
    console.log(`  FAIL ${description}`);
    failures.push(description);
  }
}

const server = spawn(process.execPath, [join(ROOT, 'scripts', 'serve.mjs'), String(PORT)], {
  stdio: 'ignore',
});

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try {
      const response = await fetch(`${BASE}/index.html`);
      if (response.ok) return;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the dev server did not start');
}

async function main() {
  await waitForServer();
  mkdirSync(OUT, { recursive: true });

  const browser = await playwright.chromium.launch({
    headless: !headed,
    args: ['--autoplay-policy=no-user-gesture-required'],
  });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile Safari/604.1',
  });

  const consoleErrors = [];
  const page = await context.newPage();
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));

  // The canvas must never exceed its viewport: a percentage-sized canvas in a
  // flow layout can feed its own backing store back into the layout and grow.
  const measure = (target) => target.evaluate(() => {
    const canvas = document.getElementById('screen').getBoundingClientRect();
    const controls = document.getElementById('controls').getBoundingClientRect();
    return {
      canvas: { width: canvas.width, height: canvas.height, bottom: canvas.bottom },
      controlsTop: controls.top,
      controlsHidden: controls.width === 0,
      window: { width: window.innerWidth, height: window.innerHeight },
      scroll: { width: document.body.scrollWidth, height: document.body.scrollHeight },
    };
  });

  const checkFit = (m, label) => [
    m.canvas.width <= m.window.width + 1 &&
    m.canvas.height <= m.window.height + 1 &&
    m.scroll.width <= m.window.width + 1,
    `${label}: the canvas fits the viewport ` +
    `(${Math.round(m.canvas.width)}x${Math.round(m.canvas.height)} in ` +
    `${m.window.width}x${m.window.height}, scroll width ${m.scroll.width})`,
  ];

  console.log('\nportrait');
  await page.goto(`${BASE}/index.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.app && window.app.el, null, { timeout: 10000 });

  check(await page.isVisible('#controls'), 'the touch pad is visible on a phone viewport');

  // Load the bundled demo ROM through the menu, the way a user would.
  await page.click('#btn-menu');
  await page.waitForSelector('#menu.is-open');
  await page.click('#btn-demo');
  await page.waitForFunction(() => window.app.nes.loaded, null, { timeout: 10000 });
  await page.waitForFunction(() => !window.app.paused, null, { timeout: 10000 });

  const romInfo = await page.evaluate(() => ({
    mapper: window.app.nes.cartridge.mapperNumber,
    title: document.getElementById('rom-title').textContent,
  }));
  check(romInfo.mapper === 0, `the demo ROM reports mapper 0 (got ${romInfo.mapper})`);
  check(/demo/i.test(romInfo.title), `the title bar shows the ROM name (got "${romInfo.title}")`);

  // Let it run for a couple of seconds of wall clock.
  await page.waitForTimeout(2000);

  const progress = await page.evaluate(() => ({
    frames: window.app.nes.frameCount,
    distinctColours: new Set(window.app.nes.frameBuffer).size,
    audioQueued: window.app.audio.queuedSamples,
    audioReady: window.app.audio.ready,
  }));

  check(progress.frames > 60, `the emulator ran ${progress.frames} frames in ~2s`);
  check(progress.distinctColours > 4,
    `the frame buffer holds a real image (${progress.distinctColours} distinct colours)`);
  check(progress.audioReady, 'the audio backend initialised');

  // The canvas should not be a flat colour.
  const canvasVariety = await page.evaluate(() => {
    const canvas = document.getElementById('screen');
    const ctx = canvas.getContext('2d');
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const seen = new Set();
    for (let i = 0; i < data.length; i += 4 * 97) {
      seen.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
    }
    return seen.size;
  });
  check(canvasVariety > 4, `the canvas shows the emulated picture (${canvasVariety} sampled colours)`);

  check(...checkFit(await measure(page), 'portrait'));

  await settle(page);
  await page.screenshot({ path: join(OUT, 'portrait.png') });

  // ---- Touch controls ----
  console.log('\ntouch controls');
  const dpad = await page.locator('.dpad').boundingBox();
  const buttonA = await page.locator('.face-button[data-button="a"]').boundingBox();

  // touchscreen.tap() releases before we could read the state, so drive raw
  // pointer events and sample the controller mid-press.
  const holdMask = await page.evaluate(async ({ box }) => {
    const target = document.getElementById('controls');
    const send = (type, x, y) => target.dispatchEvent(new PointerEvent(type, {
      pointerId: 1, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true,
    }));
    send('pointerdown', box.x + box.width * 0.9, box.y + box.height * 0.5);
    const mask = window.app.nes.controllers[0].buttons;
    send('pointerup', box.x + box.width * 0.9, box.y + box.height * 0.5);
    return mask;
  }, { box: dpad });

  check((holdMask & 0x80) !== 0, `holding the right arm sets the Right bit (mask 0x${holdMask.toString(16)})`);
  check((holdMask & 0x40) === 0, 'and does not also set Left');

  const releasedMask = await page.evaluate(() => window.app.nes.controllers[0].buttons);
  check(releasedMask === 0, 'releasing clears the controller state');

  const aMask = await page.evaluate(async ({ box }) => {
    const target = document.getElementById('controls');
    const send = (type, x, y) => target.dispatchEvent(new PointerEvent(type, {
      pointerId: 2, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true,
    }));
    send('pointerdown', box.x + box.width / 2, box.y + box.height / 2);
    const mask = window.app.nes.controllers[0].buttons;
    send('pointerup', box.x + box.width / 2, box.y + box.height / 2);
    return mask;
  }, { box: buttonA });
  check(aMask === 0x01, `tapping A sets only the A bit (mask 0x${aMask.toString(16)})`);

  // Diagonals: touching the lower-right of the D-pad should give Down+Right.
  const diagonalMask = await page.evaluate(async ({ box }) => {
    const target = document.getElementById('controls');
    const send = (type, x, y) => target.dispatchEvent(new PointerEvent(type, {
      pointerId: 3, pointerType: 'touch', clientX: x, clientY: y, bubbles: true, cancelable: true,
    }));
    send('pointerdown', box.x + box.width * 0.85, box.y + box.height * 0.85);
    const mask = window.app.nes.controllers[0].buttons;
    send('pointerup', box.x + box.width * 0.85, box.y + box.height * 0.85);
    return mask;
  }, { box: dpad });
  check((diagonalMask & 0xa0) === 0xa0,
    `the D-pad corner gives Down+Right (mask 0x${diagonalMask.toString(16)})`);

  // ---- Save states ----
  console.log('\nsave states');
  await page.click('#btn-menu');
  await page.waitForSelector('#menu.is-open');
  await page.click('[data-save="1"]');
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-load="1"]');
    return button && !button.disabled;
  }, null, { timeout: 5000 });
  check(true, 'saving to slot 1 enables its Load button');

  const thumbOk = await page.evaluate(() => {
    const img = document.querySelector('[data-thumb="1"] img');
    return Boolean(img && img.src.startsWith('data:image/png'));
  });
  check(thumbOk, 'the slot shows a thumbnail of the frame');

  await page.screenshot({ path: join(OUT, 'menu.png') });

  const loaded = await page.evaluate(async () => {
    const before = window.app.nes.frameCount;
    await window.app.loadState(1);
    return { before, after: window.app.nes.frameCount };
  });
  check(loaded.after < loaded.before, 'loading the state rewinds the frame counter');

  // ---- Landscape ----
  console.log('\nlandscape');
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(600);

  check(...checkFit(await measure(page), 'landscape'));
  const landscape = await measure(page);
  check(landscape.controlsTop < landscape.canvas.bottom, 'the pad floats over the picture in landscape');
  check(landscape.canvas.height > landscape.window.height * 0.9,
    `the picture uses the height available (${Math.round(landscape.canvas.height)} of ${landscape.window.height}px)`);

  await settle(page);
  await page.screenshot({ path: join(OUT, 'landscape.png') });

  // ---- Desktop ----
  // A separate context: reusing the mobile one would keep hasTouch/isMobile,
  // so the pointer media queries would never take the desktop branch.
  console.log('\ndesktop');
  const desktopContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
  });
  const desktop = await desktopContext.newPage();
  desktop.on('pageerror', (error) => consoleErrors.push(`desktop pageerror: ${error.message}`));
  await desktop.goto(`${BASE}/index.html`, { waitUntil: 'load' });
  await desktop.waitForFunction(() => window.app && window.app.el, null, { timeout: 10000 });
  await desktop.evaluate(() => window.app.loadDemo());
  await desktop.waitForFunction(() => window.app.nes.frameCount > 30, null, { timeout: 10000 });

  check(await desktop.isHidden('#controls'), 'the touch pad is hidden on a mouse-driven browser');
  check(...checkFit(await measure(desktop), 'desktop'));

  // The keyboard should reach the emulated controller.
  await desktop.keyboard.down('KeyX');
  const keyMask = await desktop.evaluate(() => window.app.nes.controllers[0].buttons);
  await desktop.keyboard.up('KeyX');
  const keyReleased = await desktop.evaluate(() => window.app.nes.controllers[0].buttons);
  check(keyMask === 0x01, `pressing X sets the A bit (mask 0x${keyMask.toString(16)})`);
  check(keyReleased === 0, 'releasing X clears it');

  await settle(desktop);
  await desktop.screenshot({ path: join(OUT, 'desktop.png') });

  // ---- Console hygiene ----
  console.log('\nconsole');
  // An AudioContext that cannot start without a gesture is expected in
  // automation and is handled by the app, so it does not count as a failure.
  const realErrors = consoleErrors.filter((text) => !/AudioContext|autoplay|user gesture/i.test(text));
  check(realErrors.length === 0, `no unexpected console errors${realErrors.length ? `: ${realErrors.join(' | ')}` : ''}`);

  await browser.close();

  console.log(`\nscreenshots written to ${OUT}`);
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall browser checks passed');
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => server.kill());
