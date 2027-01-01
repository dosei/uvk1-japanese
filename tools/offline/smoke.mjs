// Smoke test for the offline build: opens the staging copy from file:// and
// exercises everything that needs no real radio (the radio itself is
// tools/memedit-test/mock-serial.js).
//
//   node tools/offline/smoke.mjs <staging-dir> <tag>          offline copy
//   node tools/offline/smoke.mjs <web-dir> '' online <port>   source over http
//
// Fails (exit 1) on any page error, a failed assertion or a console error
// that is not on the allow list (the GitHub-API catalogs are expected to be
// unreachable from file:// and must fail quietly).

import { chromium } from 'playwright';
import path from 'node:path';
import process from 'node:process';

const MOCK_SERIAL = new URL('../memedit-test/mock-serial.js', import.meta.url).pathname;

const [dir, tag, mode, port] = process.argv.slice(2);
const online = mode === 'online';
if (!dir || (online ? !port : !tag)) {
  console.error('usage: node tools/offline/smoke.mjs <staging-dir> <tag> | <web-dir> "" online <port>');
  process.exit(2);
}
const url = online
  ? `http://127.0.0.1:${port}/index.html`
  : 'file://' + path.resolve(dir, 'index.html');

let failed = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'ok' : 'FAIL'}  ${msg}`);
  if (!cond) failed = 1;
};
const waitFor = async (fn, what, timeout = 15000) => {
  const start = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - start > timeout) return false;
    await new Promise(r => setTimeout(r, 100));
  }
};

const browser = await chromium.launch();
const context = await browser.newContext({ acceptDownloads: true });
const page = await context.newPage();
// Auto-accept confirm() (the read handler's "discard changes?" guard).
page.on('dialog', d => d.accept());
const pageErrors = [];
const consoleErrors = [];
page.on('pageerror', e => pageErrors.push(String(e)));
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });

await page.goto(url);
await page.addScriptTag({ path: MOCK_SERIAL });

// The page must load its RxJa tools from the classic bundle (this is the very
// bug the offline build exists for: on file:// the module versions never ran).
// Online, the same tools load as modules and fetch(); a plain http server has
// no firmware manifest, so the installer/catalog/ja/flash checks are offline
// only and the module tools are proven by the editors below.
if (!online) {
  ok(await waitFor(async () =>
    (await page.$eval('#rxjaInstallVersion', el => el.options.length)) >= 1),
    'stepped installer: version list loaded (bundle ran, embedded manifest read)');
  ok(await page.$eval('#rxjaInstallVersion', (el, t) =>
    [...el.options].some(o => o.value === t), tag), `installer lists ${tag}`);

  const catalog = await page.evaluate(async () => await window.RxJaCatalog.releases());
  ok(catalog.length === 1 && /ja_res\.bin$/.test(catalog[0].ja.url),
    'catalog: one embedded release with Japanese data');

  ok(await page.evaluate(u => window.RxJaOffline.bytes(u).length > 0,
    `firmware/${tag}/f4hwn.rxja.bin`),
    'registry resolves an embedded firmware by page-relative key');
  ok(await page.evaluate(() => window.RxJaOffline.bytes('presets/jp-common.csv').length > 0),
    'registry resolves the memory preset');
} else {
  ok(await page.evaluate(() => window.RxJaOffline.bytes('presets/jp-common.csv') === null),
    'registry stays empty online (falls through to fetch)');
}

// Memory editor: preset, then read and write against the mock radio -- the
// exact buttons that were dead in a browser-saved copy. Real nav clicks, so
// requestPort() gets its user activation.
await page.click('[data-route="memory"]');
await page.click('#rxjaMemRead');
ok(await waitFor(() => page.$eval('#rxjaMemPanel', el => el.dataset.state === 'done')),
  'memory editor: read from the (mock) radio finishes');
ok(await page.evaluate(() => window.mockRadio.log.some(e => e.cmd === 'read')),
  'memory editor: the radio actually answered reads');

await page.evaluate(() => document.getElementById('rxjaMemPreset').click());
ok(await waitFor(() => page.$eval('#rxjaMemImportDialog', el => el.open)),
  'memory editor: preset parsed, import dialog opens');
await page.click('#rxjaMemImportDialog button[value="replace"]');
ok(await waitFor(() => page.$eval('#rxjaMemPanel', el => el.dataset.state === 'done')),
  'memory editor: preset imported from the embedded copy');

await page.click('#rxjaMemWrite');
ok(await waitFor(() => page.$eval('#rxjaMemWriteDialog', el => el.open)),
  'memory editor: write confirmation opens');
await page.click('#rxjaMemWriteDialog button[value="write"]');
ok(await waitFor(() => page.$eval('#rxjaMemPanel', el =>
  ['done', 'skipped'].includes(el.dataset.state))),
  'memory editor: write to the (mock) radio finishes');
ok(await page.evaluate(() => window.mockRadio.log.some(e => e.cmd === 'write')),
  'memory editor: the radio actually took writes');

// FM editor: read (same serial stack, different mapping). The mock ships with
// flags 3 (no FM bit); the FM editor needs 0x0748 flag bit 2 like RxJa v2+.
await page.evaluate(() => { window.mockRadio.info = { flags: 7, version: 'v4.1.3' }; });
await page.click('[data-route="fm-stations"]');
await page.click('#rxjaFmRead');
ok(await waitFor(() => page.$eval('#rxjaFmPanel', el =>
  ['done', 'skipped'].includes(el.dataset.state))),
  'FM editor: read from the (mock) radio finishes');

if (!online) {
  // Japanese data view: the bundled release must load from the registry.
  await page.evaluate(() => window.dispatchEvent(
    new CustomEvent('uvstudio:toolviewchange', { detail: { view: 'ja-data' } })));
  ok(await waitFor(() => page.$eval('#rxjaJaImage', el =>
    el.textContent.trim() !== '' && el.dataset.bad !== 'true')),
    'Japanese data: bundled release loads and checks out');

  // flash.js: the firmware catalog's own load path must serve the embedded image.
  await page.evaluate(u => window.UVStudioFlash.loadFirmwareFromURL(
    new URL(`firmware/${u}/f4hwn.rxja.bin`, location.href).href), tag);
  ok(await waitFor(() => page.$eval('#fileName', el =>
    el.textContent === 'f4hwn.rxja.bin' && el.classList.contains('has-file'))),
    'flash: embedded firmware loads through loadFirmwareFromURL');
}

// Live viewer scripts are classic already; just confirm the tool registered.
ok(await page.evaluate(() => typeof window.UVStudioSerial === 'object'),
  'live viewer: serial stack present');

const allowed = /Failed to load resource|api\.github\.com/i;   // catalogs, offline by design
const unexpected = consoleErrors.filter(e => !allowed.test(e));
ok(pageErrors.length === 0, `no page errors (${pageErrors.join(' | ')})`);
ok(unexpected.length === 0, `no unexpected console errors (${unexpected.join(' | ')})`);

await browser.close();
console.log(failed ? 'SMOKE FAILED' : 'smoke passed');
process.exit(failed);
