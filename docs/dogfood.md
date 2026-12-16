# Dogfood a disposable app in Chromium

A customer enters a coupon, refreshes the checkout, then double-clicks Apply. Does the order still cost $8? [The demo](../browser/demo.mjs) puts that expectation in Node, outside the synthetic store. A second version of the store subtracts another $2 on every submission. The same gestures should expose that bug and leave the original version green.

## Run the offline experiment

Use Node 20+ with Playwright and its matching Chromium installed in a test environment. The demo was exercised with Playwright 1.62.1. These tools are optional. The regular test suite uses a simulated page.

```sh
node --test browser/demo.mjs
```

With `TEST_WITNESS_DIR` unset, the demo starts fresh offline browser contexts and serves synthetic HTML from memory. It prints the evidence directory. No running server, external site, account or model is needed.

1. The clean checkout must pass 35 gestures, with a check before the first and after each one.
2. The broken checkout must fail on the expected double discount.
3. Replaying the failing prefix in a new context must produce the same wrong total.

Set `TEST_SEED` to an integer between 0 and 4294967295 to vary the order. Default seed 11 reproduces a $4 checkout after a customer submits the coupon with Enter and then double-clicks Apply. Seed 1 reaches $6 with a refresh followed by a double-click.

## Run one variant through verify

The candidate commit must include the two browser files. Use a local integration image containing Node, tsx and Playwright under `/app/node_modules`, with the matching Chromium available in the image and writable browser state under `/tmp`. Use the same isolated database and explicit profile as [verify](../README.md#verify). Register this entry under `verify.journeys`.

```json
{
  "coupon": {
    "appDir": ".",
    "entry": "browser/demo.mjs",
    "fixtures": ["browser/dogfood.mjs"],
    "port": 3173,
    "timeoutSeconds": 90,
    "environment": { "TEST_SEED": "11", "TEST_CHECKOUT": "clean" },
    "witnesses": ["dogfood.png"]
  }
}
```

When verify supplies `TEST_WITNESS_DIR`, the demo tests exactly one version. Change `TEST_CHECKOUT` to `broken` for a negative control. That journey must fail. Inspect `witness/dogfood.json` and `witness/dogfood.png` inside the attempt. A browser crash can leave only the JSON. The existing verify receipt checks the PNG and retains its `browser: unproven` qualification. A candidate can change its tests or fabricate evidence, so keep an independently reviewed copy of any checks used for acceptance.

## Adapt to your app

Keep this experiment in a trusted journey on an isolated app with synthetic data, a fresh browser context and a disposable backend. The driver checks the page's loopback origin between gestures. Network isolation, popup containment and preventing real transactions remain the responsibility of the test environment. Restrict actions to test controls. Set Playwright action timeouts and a timeout on the overall test.

After opening the test app at `http://127.0.0.1:<port>`, provide a small set of named gestures and an explicit behavioral check. For example, after setting up a cart containing one $10 item and providing a helper that fills a valid coupon, exercise these interactions.

```js
import { dogfood } from './dogfood.mjs';

let expected = '10';
await dogfood({
  page,
  witnessDir: process.env.TEST_WITNESS_DIR,
  seed: Number(process.env.TEST_SEED ?? 11),
  steps: 40,
  actions: {
    async double(page) {
      await fillCoupon(page);
      await page.getByRole('button', { name: 'Apply' }).dblclick();
      expected = '8';
    },
    reload: page => page.reload(),
    small: page => page.setViewportSize({ width: 320, height: 568 }),
  },
  async check(page) {
    return await page.locator('output').innerText() === expected;
  },
});
```

Each complete round shuffles the action list without replacement. Each action must handle the states it can encounter. Wait for the actual UI result when an app updates asynchronously. A failed gesture, uncaught page exception, crash, popup, unexpected origin, missing screenshot, or check that fails to return `true` fails the journey.

Use a fresh output directory each time. The JSON records the seed, completed check count and attempted action names through the first failure. Give the driver `replay: report.actions` in a fresh fixture to repeat that sequence exactly, even if the action list has grown. Replay accepts only registered names. Keep the same app version and data when diagnosing a failure. The sequence reproduces gestures, while network timing and other sources of nondeterminism can vary.
