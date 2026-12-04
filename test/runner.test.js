// Unit tests for src/runner.js using duck-typed page/browser stubs.
// runner.js never imports Playwright itself (the CLI passes a browser in),
// so no browser is needed: the stubs record what the runner asks for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { seededRandomScript, resolveTarget, executeStep, runProof } from '../src/runner.js';

// ---------- stubs ----------

function makeLocator(desc, behaviour = {}) {
  const calls = [];
  const loc = {
    desc, calls,
    nth: (n) => makeLocator({ ...desc, nth: n }, behaviour),
    click: async (o) => { calls.push(['click', o]); if (behaviour.clickThrows) throw new Error('not clickable\nmore'); },
    fill: async (v, o) => calls.push(['fill', v, o]),
    selectOption: async (v, o) => calls.push(['select', v, o]),
    check: async (o) => calls.push(['check', o]),
    waitFor: async (o) => { calls.push(['waitFor', o]); if (behaviour.waitThrows) throw new Error('timeout waiting'); },
    textContent: async () => (typeof behaviour.text === 'function' ? behaviour.text() : behaviour.text ?? ''),
    count: async () => behaviour.count ?? 0,
  };
  return loc;
}

function makePage(behaviour = {}) {
  const page = {
    made: [], gotos: [], keys: [], handlers: {}, url: () => behaviour.url ?? 'http://app.test/',
    getByRole: (role, opts) => page._mk({ by: 'role', role, opts }),
    getByLabel: (label, opts) => page._mk({ by: 'label', label, opts }),
    getByText: (text, opts) => page._mk({ by: 'text', text, opts }),
    getByTestId: (id) => page._mk({ by: 'testId', id }),
    getByPlaceholder: (p, opts) => page._mk({ by: 'placeholder', p, opts }),
    _mk: (desc) => { const l = makeLocator(desc, behaviour); page.made.push(l); return l; },
    goto: async (url, o) => { page.gotos.push([url, o]); if (behaviour.gotoThrows) throw new Error('net::ERR_CONNECTION_REFUSED'); },
    keyboard: { press: async (k) => page.keys.push(k) },
    clock: { install: async (o) => { page.clockInstalled = o; } },
    on: (ev, fn) => { page.handlers[ev] = fn; },
    coverage: { startJSCoverage: async () => {}, stopJSCoverage: async () => [] },
    video: () => null,
  };
  return page;
}

function makeBrowser(pageBehaviour = {}) {
  const b = { contexts: [] };
  b.newContext = async (opts) => {
    const ctx = {
      opts, initScripts: [], routes: [], closed: false,
      addInitScript: async (s) => ctx.initScripts.push(s),
      route: async (pattern, handler) => ctx.routes.push([pattern, handler]),
      newPage: async () => { ctx.page = makePage(pageBehaviour); return ctx.page; },
      close: async () => { ctx.closed = true; },
    };
    b.contexts.push(ctx);
    return ctx;
  };
  return b;
}

const BASE = 'http://app.test:3000';
const proof = (steps, extra = {}) => ({ steps, ...extra });

// ---------- seededRandomScript ----------

function sequence(seed, n = 5) {
  const ctx = { Math: Object.create(Math) };
  vm.runInNewContext(seededRandomScript(seed), ctx);
  return Array.from({ length: n }, () => ctx.Math.random());
}

test('seeded Math.random is deterministic for a seed and stays in [0, 1)', () => {
  const a = sequence(42, 50);
  assert.deepEqual(a, sequence(42, 50));
  assert.ok(a.every((x) => x >= 0 && x < 1));
  assert.equal(new Set(a).size, a.length);
});

test('different seeds give different sequences; seeds are coerced to uint32', () => {
  assert.notDeepEqual(sequence(1), sequence(2));
  assert.deepEqual(sequence(-1), sequence(4294967295));
  assert.deepEqual(sequence('7'), sequence(7));
});

// ---------- resolveTarget ----------

test('resolveTarget maps each semantic locator to the matching Playwright getter', () => {
  const page = makePage();
  assert.deepEqual(resolveTarget(page, { role: 'button', name: 'Save' }).desc,
    { by: 'role', role: 'button', opts: { name: 'Save', exact: false } });
  assert.deepEqual(resolveTarget(page, { role: 'list' }).desc, { by: 'role', role: 'list', opts: {} });
  assert.deepEqual(resolveTarget(page, { label: 'Email', exact: true }).desc, { by: 'label', label: 'Email', opts: { exact: true } });
  assert.deepEqual(resolveTarget(page, { text: 'Hi' }).desc, { by: 'text', text: 'Hi', opts: { exact: false } });
  assert.deepEqual(resolveTarget(page, { testId: 'x' }).desc, { by: 'testId', id: 'x' });
  assert.deepEqual(resolveTarget(page, { placeholder: 'Search' }).desc, { by: 'placeholder', p: 'Search', opts: { exact: false } });
});

test('resolveTarget applies nth only when asked (no implicit .first())', () => {
  const page = makePage();
  assert.equal(resolveTarget(page, { text: 'Row', nth: 2 }).desc.nth, 2);
  assert.equal(resolveTarget(page, { text: 'Row', nth: 0 }).desc.nth, 0);
  assert.equal('nth' in resolveTarget(page, { text: 'Row' }).desc, false);
});

test('resolveTarget throws for a target with no locator', () => {
  assert.throws(() => resolveTarget(makePage(), { nth: 1 }), /no locator/);
});

// ---------- executeStep ----------

test('goto resolves the path against the app base URL', async () => {
  const page = makePage();
  await executeStep(page, { action: 'goto', path: '/invoices?x=1' }, BASE, 500);
  assert.deepEqual(page.gotos[0], ['http://app.test:3000/invoices?x=1', { timeout: 500 }]);
});

test('interaction steps pass the timeout and stringify values', async () => {
  const page = makePage();
  await executeStep(page, { action: 'click', target: { text: 'Go' } }, BASE, 321);
  await executeStep(page, { action: 'fill', target: { label: 'Qty' }, value: 5 }, BASE, 321);
  await executeStep(page, { action: 'select', target: { label: 'Size' }, value: 'L' }, BASE, 321);
  await executeStep(page, { action: 'check', target: { label: 'Agree' } }, BASE, 321);
  await executeStep(page, { action: 'press', key: 'Enter' }, BASE, 321);
  assert.deepEqual(page.made.map((l) => l.calls[0]), [
    ['click', { timeout: 321 }], ['fill', '5', { timeout: 321 }], ['select', 'L', { timeout: 321 }], ['check', { timeout: 321 }],
  ]);
  assert.deepEqual(page.keys, ['Enter']);
});

test('expect_visible / expect_hidden wait for the right state', async () => {
  const page = makePage();
  await executeStep(page, { action: 'expect_visible', target: { text: 'A' } }, BASE, 100);
  await executeStep(page, { action: 'expect_hidden', target: { text: 'B' } }, BASE, 100);
  assert.deepEqual(page.made.map((l) => l.calls[0][1].state), ['visible', 'hidden']);
});

test('expect_text polls until the text appears', async () => {
  let n = 0;
  const page = makePage({ text: () => (++n >= 3 ? 'Total: $40' : 'Loading') });
  await executeStep(page, { action: 'expect_text', target: { testId: 't' }, text: '$40' }, BASE, 2000);
  assert.ok(n >= 3);
});

test('expect_text failure reports what was last seen', async () => {
  const page = makePage({ text: 'Total: $0' });
  await assert.rejects(
    executeStep(page, { action: 'expect_text', target: { testId: 't' }, text: '$40' }, BASE, 250),
    /expected text "\$40" \(last seen: "Total: \$0"\)/,
  );
});

test('expect_url matches the pattern as a regex', async () => {
  await executeStep(makePage({ url: 'http://app.test/done/7' }), { action: 'expect_url', pattern: '/done/\\d+$' }, BASE, 250);
  await assert.rejects(executeStep(makePage({ url: 'http://app.test/x' }), { action: 'expect_url', pattern: 'done' }, BASE, 250),
    /expected URL to match \/done\//);
});

test('expect_count requires an exact count', async () => {
  await executeStep(makePage({ count: 3 }), { action: 'expect_count', target: { role: 'row' }, count: 3 }, BASE, 250);
  await assert.rejects(executeStep(makePage({ count: 2 }), { action: 'expect_count', target: { role: 'row' }, count: 3 }, BASE, 250),
    /expected 3 matching elements \(last seen: 2 elements\)/);
});

test('an unknown action throws', async () => {
  await assert.rejects(executeStep(makePage(), { action: 'hover' }, BASE, 100), /unknown action hover/);
});

// ---------- runProof ----------

test('runProof applies identical determinism controls and passes a clean proof', async () => {
  const browser = makeBrowser({ text: 'ok' });
  const res = await runProof(browser, proof([
    { action: 'click', target: { text: 'Go' } }, { action: 'expect_text', target: { testId: 'r' }, text: 'ok' },
  ], { start_path: '/start' }), { baseUrl: BASE, seed: 9 });
  const ctx = browser.contexts[0];
  assert.equal(res.ok, true);
  assert.equal(res.errorKind, null);
  assert.deepEqual(res.steps.map((s) => s.ok), [true, true]);
  assert.deepEqual(ctx.opts.viewport, { width: 1280, height: 800 });
  assert.equal(ctx.opts.timezoneId, 'UTC');
  assert.equal(ctx.opts.locale, 'en-US');
  assert.equal(ctx.opts.reducedMotion, 'reduce');
  assert.equal(ctx.initScripts[0].content, seededRandomScript(9));
  assert.deepEqual(ctx.page.clockInstalled, { time: new Date('2026-01-01T09:00:00Z') });
  assert.equal(ctx.page.gotos[0][0], 'http://app.test:3000/start');
  assert.equal(ctx.closed, true);
});

test('a failing assertion step is classified as "assertion"', async () => {
  const res = await runProof(makeBrowser({ waitThrows: true }),
    proof([{ action: 'expect_visible', target: { text: 'Saved' } }]), { baseUrl: BASE });
  assert.equal(res.ok, false);
  assert.equal(res.errorKind, 'assertion');
  assert.match(res.error, /^step 1 \(expect_visible\): timeout waiting/);
});

test('a failing action step is "unreplayable" and stops the run; error keeps only the first line', async () => {
  const res = await runProof(makeBrowser({ clickThrows: true }), proof([
    { action: 'click', target: { text: 'New' } }, { action: 'expect_visible', target: { text: 'X' } },
  ]), { baseUrl: BASE });
  assert.equal(res.errorKind, 'unreplayable');
  assert.equal(res.error, 'step 1 (click): not clickable');
  assert.equal(res.steps.length, 1);
});

test('an app that will not load is "infra", never an assertion', async () => {
  const browser = makeBrowser({ gotoThrows: true });
  const res = await runProof(browser, proof([{ action: 'expect_visible', target: { text: 'X' } }]), { baseUrl: BASE });
  assert.equal(res.errorKind, 'infra');
  assert.match(res.error, /^could not load \/: net::ERR_CONNECTION_REFUSED/);
  assert.equal(browser.contexts[0].closed, true);
});

test('requests to other hosts are blocked unless allowExternal is set', async () => {
  const browser = makeBrowser({ text: '' });
  await runProof(browser, proof([{ action: 'press', key: 'a' }]), { baseUrl: BASE });
  const [[pattern, handler]] = browser.contexts[0].routes;
  assert.equal(pattern, '**/*');
  const route = (url) => { const r = { did: null, request: () => ({ url: () => url }) };
    r.continue = () => { r.did = 'continue'; }; r.abort = () => { r.did = 'abort'; }; handler(r); return r.did; };
  assert.equal(route('http://app.test:3000/api/x'), 'continue');
  assert.equal(route('data:image/png;base64,AA'), 'continue');
  assert.equal(route('https://cdn.example.com/lib.js'), 'abort');
  assert.equal(route('http://app.test:4000/other-port'), 'abort');

  const open = makeBrowser();
  await runProof(open, proof([{ action: 'press', key: 'a' }]), { baseUrl: BASE, allowExternal: true });
  assert.equal(open.contexts[0].routes.length, 0);
});

test('page errors are collected (first line only)', async () => {
  const browser = makeBrowser();
  const orig = browser.newContext;
  browser.newContext = async (o) => {
    const ctx = await orig(o);
    const np = ctx.newPage;
    ctx.newPage = async () => { const p = await np(); const on = p.on; p.on = (ev, fn) => { on(ev, fn); if (ev === 'pageerror') fn(new Error('boom\nstack')); }; return p; };
    return ctx;
  };
  const res = await runProof(browser, proof([{ action: 'press', key: 'a' }]), { baseUrl: BASE });
  assert.deepEqual(res.pageErrors, ['boom']);
});
