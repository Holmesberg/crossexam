// Opt-in. Uses only static, synthetic HTML. No application or server required.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dogfood } from './dogfood.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const destination = process.env.TEST_WITNESS_DIR;
const url = 'http://127.0.0.1:' + (process.env.TEST_BROWSER_PORT ?? 3173) + '/';
const seed = Number(process.env.TEST_SEED ?? 11);

function shop(broken) {
  return `<!doctype html><title>Demo checkout</title>
  <h1>Checkout</h1><p>Use SAVE for $2 off your $10 order.</p>
  <form><label>Coupon <input></label><button>Apply</button></form>
  <button type="button">Clear</button><p>Total $<output></output></p>
  <script>
    const input = document.querySelector('input');
    let total = Number(localStorage.getItem('total') ?? 10);
    function render() {
      document.querySelector('output').textContent = total;
      localStorage.setItem('total', total);
    }
    document.querySelector('form').onsubmit = event => {
      event.preventDefault();
      if (input.value === 'SAVE') total = ${broken ? 'total - 2' : '8'};
      render();
    };
    document.querySelector('button[type=button]').onclick = () => {
      total = 10;
      render();
    };
    render();
  </script>`;
}

async function exercise(browser, witnessDir, broken, replay) {
  fs.mkdirSync(witnessDir, { recursive: true });
  const context = await browser.newContext({ serviceWorkers: 'block', offline: true });
  try {
    await context.route('**/*', route => route.request().url() === url
      ? route.fulfill({ contentType: 'text/html', body: shop(broken) }) : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    await page.goto(url);
    // This model of the contract stays outside the application.
    let applied = false;
    const input = page.getByLabel('Coupon');
    const submit = page.getByRole('button', { name: 'Apply' });
    const actions = {
      async double() {
        await input.fill('SAVE');
        await submit.dblclick();
        applied = true;
      },
      async enter() {
        await input.fill('SAVE');
        await input.press('Enter');
        applied = true;
      },
      async invalid() {
        await input.fill(' SAVE 🧾 ');
        await submit.click();
      },
      async clear() {
        await page.getByRole('button', { name: 'Clear' }).click();
        applied = false;
      },
      refresh: () => page.reload(),
      narrow: () => page.setViewportSize({ width: 320, height: 568 }),
      wide: () => page.setViewportSize({ width: 1440, height: 800 }),
    };
    return await dogfood({
      page, seed, actions, witnessDir, replay, steps: 35,
      async check() {
        const actual = await page.locator('output').innerText();
        assert.equal(actual, applied ? '8' : '10', 'Coupon total violated the contract');
        return true;
      },
    });
  } finally {
    await context.close();
  }
}

test('a coupon can only reduce the order total once', async t => {
  const browser = await chromium.launch({ headless: true });
  try {
    // A registered verify journey tests one version and never swallows the regression.
    if (destination) {
      const variant = process.env.TEST_CHECKOUT ?? 'clean';
      assert.ok(['clean', 'broken'].includes(variant), 'TEST_CHECKOUT must be clean or broken.');
      await exercise(browser, destination, variant === 'broken');
      return;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crossexam-dogfood-'));
    t.diagnostic('Disposable evidence in ' + root);
    const clean = await exercise(browser, path.join(root, 'clean'), false);
    assert.equal(clean.checks, 36);
    const reports = [];
    const totals = [];
    for (const name of ['broken', 'replayed']) {
      await assert.rejects(exercise(browser, path.join(root, name), true, reports[0]?.actions),
        error => {
          totals.push(error.actual);
          return error.code === 'ERR_ASSERTION' && ['4', '6'].includes(error.actual) && error.expected === '8';
        });
      const report = JSON.parse(fs.readFileSync(path.join(root, name, 'dogfood.json'), 'utf8'));
      assert.equal(report.passed, false);
      assert.equal(report.stage, 'check');
      assert.deepEqual(report.actions, clean.actions.slice(0, report.actions.length));
      assert.equal(report.checks, report.actions.length);
      assert.ok(fs.statSync(path.join(root, name, 'dogfood.png')).size > 1000);
      reports.push(report);
    }
    assert.deepEqual(reports[0].actions, reports[1].actions);
    assert.equal(totals[1], totals[0]);
    t.diagnostic('Seed ' + seed + ' reached $' + totals[0] + ' instead of $8 with ' + reports[0].actions.join(', '));
  } finally {
    await browser.close();
  }
});
