// Browser smoke test.
//
// The whole point of the build is a page that runs from the filesystem with no
// server, so this opens gba.html over file:// — not http:// — and checks that
// the emulator boots, renders, takes input and survives a rotation.
//
// Playwright is not a dependency; the test finds it if installed and skips if
// not.
//
//   node tests/browser.mjs [--headed] [--out DIR]

import { createRequire } from 'node:module';
import { mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = join(ROOT, 'gba.html');
const FILE_URL = `file://${PAGE}`;

const args = process.argv.slice(2);
const headed = args.includes('--headed');
const outIndex = args.indexOf('--out');
const OUT = outIndex >= 0 ? args[outIndex + 1] : join(ROOT, 'screenshots');

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const candidate of [
    'playwright',
    '/opt/node22/lib/node_modules/playwright',
    '/usr/lib/node_modules/playwright',
    '/usr/local/lib/node_modules/playwright',
  ]) {
    try { return require(candidate); } catch { /* try the next */ }
  }
  return null;
}

const playwright = loadPlaywright();
if (!playwright) {
  console.log('playwright not found — skipping the browser smoke test');
  process.exit(0);
}

if (!existsSync(PAGE)) {
  console.error(`${PAGE} does not exist; run "node scripts/build.mjs" first`);
  process.exit(1);
}

const failures = [];
function check(condition, description) {
  console.log(`  ${condition ? 'ok  ' : 'FAIL'} ${description}`);
  if (!condition) failures.push(description);
}

/** Hold a touch on the pad and sample the emulated key state mid-press. */
const holdAndRead = (page, box, fraction) => page.evaluate(({ box, fraction }) => {
  const target = document.getElementById('controls');
  const x = box.x + box.width * fraction.x;
  const y = box.y + box.height * fraction.y;
  const send = (type) => target.dispatchEvent(new PointerEvent(type, {
    pointerId: 7, pointerType: 'touch', clientX: x, clientY: y,
    bubbles: true, cancelable: true,
  }));
  send('pointerdown');
  // KEYINPUT is active-low, so invert it to get the pressed buttons.
  const pressed = (~window.app.gba.io.keyInput) & 0x3ff;
  send('pointerup');
  return { pressed, released: (~window.app.gba.io.keyInput) & 0x3ff };
}, { box, fraction });

async function main() {
  mkdirSync(OUT, { recursive: true });

  const browser = await playwright.chromium.launch({
    headless: !headed,
    args: ['--autoplay-policy=no-user-gesture-required', '--allow-file-access-from-files'],
  });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });

  const errors = [];
  const page = await context.newPage();
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));

  console.log(`\nloading ${FILE_URL}`);
  await page.goto(FILE_URL, { waitUntil: 'load' });
  await page.waitForFunction(() => window.app && window.app.el, null, { timeout: 15000 });
  check(true, 'the page loads and starts from file:// with no server');

  check(await page.isVisible('#controls'), 'the touch pad is visible on a phone viewport');

  // ---- Boot the bundled demo ----
  console.log('\ndemo ROM');
  await page.click('#btn-menu');
  await page.click('#btn-demo');
  await page.waitForFunction(() => window.app.gba.loaded, null, { timeout: 10000 });
  await page.waitForFunction(() => !window.app.paused, null, { timeout: 10000 });

  const header = await page.evaluate(() => ({
    title: window.app.gba.header.title,
    saveType: window.app.gba.header.saveType,
  }));
  check(header.title === 'GBA DEMO', `the header parses (title "${header.title}")`);
  check(header.saveType === 'sram', `the save type is detected (${header.saveType})`);

  await page.waitForTimeout(2000);

  const progress = await page.evaluate(() => ({
    frames: window.app.gba.frameCount,
    colours: new Set(window.app.gba.framebuffer).size,
    audio: Boolean(window.app.audio),
  }));
  check(progress.frames > 60, `the emulator ran ${progress.frames} frames in ~2s`);
  check(progress.colours > 8, `the frame buffer holds a real image (${progress.colours} colours)`);
  check(progress.audio, 'the audio backend initialised');

  // The canvas must show the picture, not a flat fill.
  const canvasColours = await page.evaluate(() => {
    const canvas = document.getElementById('screen');
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    const seen = new Set();
    for (let i = 0; i < data.length; i += 4 * 137) {
      seen.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
    }
    return seen.size;
  });
  check(canvasColours > 8, `the canvas shows the emulated picture (${canvasColours} sampled colours)`);

  await page.waitForFunction(
    () => !document.getElementById('toast').classList.contains('is-visible'),
    null, { timeout: 5000 },
  ).catch(() => {});
  await page.screenshot({ path: join(OUT, 'portrait.png') });

  // ---- Layout ----
  const measure = () => page.evaluate(() => {
    const canvas = document.getElementById('screen').getBoundingClientRect();
    return {
      canvas: { width: canvas.width, height: canvas.height },
      window: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.body.scrollWidth,
    };
  });

  const portrait = await measure();
  check(
    portrait.canvas.width <= portrait.window.width + 1 &&
    portrait.canvas.height <= portrait.window.height + 1 &&
    portrait.scrollWidth <= portrait.window.width + 1,
    `portrait: the canvas fits the viewport (${Math.round(portrait.canvas.width)}x` +
    `${Math.round(portrait.canvas.height)} in ${portrait.window.width}x${portrait.window.height})`,
  );

  // ---- Touch input ----
  console.log('\ntouch controls');
  const dpad = await page.locator('.dpad').boundingBox();
  const buttonA = await page.locator('.face-button[data-button="a"]').boundingBox();
  const shoulderL = await page.locator('.shoulder[data-button="l"]').boundingBox();

  const right = await holdAndRead(page, dpad, { x: 0.9, y: 0.5 });
  check((right.pressed & 0x10) !== 0, `the D-pad right arm sets Right (mask 0x${right.pressed.toString(16)})`);
  check((right.pressed & 0x20) === 0, 'and does not also set Left');
  check(right.released === 0, 'releasing clears the key state');

  const diagonal = await holdAndRead(page, dpad, { x: 0.85, y: 0.85 });
  check((diagonal.pressed & 0x90) === 0x90,
    `the D-pad corner gives Down+Right (mask 0x${diagonal.pressed.toString(16)})`);

  const a = await holdAndRead(page, buttonA, { x: 0.5, y: 0.5 });
  check(a.pressed === 0x01, `tapping A sets only A (mask 0x${a.pressed.toString(16)})`);

  const l = await holdAndRead(page, shoulderL, { x: 0.5, y: 0.5 });
  check(l.pressed === 0x200, `the L shoulder sets its own bit (mask 0x${l.pressed.toString(16)})`);

  // ---- Save states ----
  console.log('\nsave states');
  await page.click('#btn-menu');
  await page.click('[data-save="1"]');
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-load="1"]');
    return button && !button.disabled;
  }, null, { timeout: 5000 });
  check(true, 'saving to slot 1 enables its Load button');

  const rewound = await page.evaluate(() => {
    const before = window.app.gba.frameCount;
    window.app.loadState(1);
    return window.app.gba.frameCount < before;
  });
  check(rewound, 'loading the state rewinds the machine');

  await page.screenshot({ path: join(OUT, 'menu.png') });
  // loadState() already dismissed the menu, so only close it if it is open.
  await page.evaluate(() => window.app.closeMenu());

  // ---- Landscape ----
  console.log('\nlandscape');
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(600);

  const landscape = await measure();
  check(
    landscape.canvas.width <= landscape.window.width + 1 &&
    landscape.canvas.height <= landscape.window.height + 1 &&
    landscape.scrollWidth <= landscape.window.width + 1,
    `landscape: the canvas fits the viewport (${Math.round(landscape.canvas.width)}x` +
    `${Math.round(landscape.canvas.height)} in ${landscape.window.width}x${landscape.window.height})`,
  );
  await page.screenshot({ path: join(OUT, 'landscape.png') });

  // ---- Offline ----
  console.log('\noffline');
  // A file:// page cannot make network requests anyway, but assert that the
  // build really did not reference anything external.
  const externals = await page.evaluate(() => {
    const urls = [];
    for (const element of document.querySelectorAll('[src], [href]')) {
      const value = element.getAttribute('src') || element.getAttribute('href');
      if (value && !value.startsWith('#') && !value.startsWith('data:')) urls.push(value);
    }
    return urls;
  });
  check(externals.length === 0, `the page references no external resources${externals.length ? `: ${externals.join(', ')}` : ''}`);

  // ---- Desktop ----
  console.log('\ndesktop');
  const desktopContext = await browser.newContext({
    viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false,
  });
  const desktop = await desktopContext.newPage();
  desktop.on('pageerror', (error) => errors.push(`desktop pageerror: ${error.message}`));
  await desktop.goto(FILE_URL, { waitUntil: 'load' });
  await desktop.waitForFunction(() => window.app && window.app.el, null, { timeout: 15000 });
  await desktop.evaluate(() => window.app.loadDemo());
  await desktop.waitForFunction(() => window.app.gba.frameCount > 30, null, { timeout: 10000 });

  check(await desktop.isHidden('#controls'), 'the touch pad is hidden on a mouse-driven browser');

  await desktop.keyboard.down('KeyX');
  const keyPressed = await desktop.evaluate(() => (~window.app.gba.io.keyInput) & 0x3ff);
  await desktop.keyboard.up('KeyX');
  const keyReleased = await desktop.evaluate(() => (~window.app.gba.io.keyInput) & 0x3ff);
  check(keyPressed === 0x01, `pressing X sets A (mask 0x${keyPressed.toString(16)})`);
  check(keyReleased === 0, 'releasing X clears it');

  await desktop.screenshot({ path: join(OUT, 'desktop.png') });

  // ---- Console hygiene ----
  console.log('\nconsole');
  const real = errors.filter((text) => !/AudioContext|autoplay|user gesture/i.test(text));
  check(real.length === 0, `no unexpected console errors${real.length ? `: ${real.join(' | ')}` : ''}`);

  await browser.close();

  console.log(`\nscreenshots written to ${OUT}`);
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall browser checks passed');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
