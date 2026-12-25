import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';
import { findChromeExecutable, resolveDefaultChromeDir } from '../scripts/runtime-platform.mjs';
import { advanceToSummary, openIpgs, openIpgsForm } from '../scripts/generate-proposal.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('activates the focused iPGS+ anchor even if a pointer click misses after layout shifts', async () => {
  const pgs = { url: () => 'https://aiahk-apps.example.test/pgs/index', isClosed: () => false, evaluate: async () => true };
  const pages = [];
  const agency = {
    url: () => 'https://aiahk-blob01-prd.aia.com.hk/agency/zh-hk/electronic',
    isClosed: () => false,
    context: () => ({ pages: () => pages }),
    getByRole: () => ({ first: () => ({
      click: async () => {}, // The real pointer click reached a wrapper, not the anchor.
      press: async key => { assert.equal(key, 'Enter'); pages.push(pgs); },
    }) }),
  };
  pages.push(agency);
  assert.equal(await openIpgs(agency, { entryWaitMs: 800 }), pgs);
});

test('reloads the electronic services page once on the portal error without changing the context', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const pgs = { url: () => 'https://aiahk-apps.example.test/pgs/index', isClosed: () => false, evaluate: async () => true };
  const pages = [];
  let reloads = 0;
  const agency = {
    url: () => 'https://aiahk-blob01-prd.aia.com.hk/agency/zh-hk/electronic',
    isClosed: () => false,
    context: () => ({ pages: () => pages }),
    reload: async () => { reloads++; },
    getByText: text => {
      assert.equal(text, '發生意外錯誤，請重試。');
      return { first: () => ({ isVisible: async () => true }) };
    },
    getByRole: () => ({ first: () => ({ press: async () => {
      if (!reloads) throw new Error('The error page has no link');
      pages.push(pgs);
    } }) }),
  };
  pages.push(agency);
  assert.equal(await openIpgs(agency, { entryWaitMs: 800 }), pgs);
  assert.equal(reloads, 1);
  assert.match(log.mock.calls[0].arguments[0], /IPGS_PORTAL_RETRY/);
});

test('activates a late portal link without requesting manual entry', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const pages = [];
  let presses = 0;
  const pgs = { url: () => 'https://aiahk-apps.example.test/pgs/index', isClosed: () => false, evaluate: async () => true };
  const agency = {
    url: () => 'https://portal.example.test/electronic',
    isClosed: () => false,
    context: () => ({ pages: () => pages }),
    getByText: () => ({ first: () => ({ isVisible: async () => false }) }),
    getByRole: () => ({ first: () => ({
      isVisible: async () => true,
      press: async () => {
        if (++presses === 1) throw new Error('not ready');
        pages.push(pgs);
      },
    }) }),
  };
  pages.push(agency);
  assert.equal(await openIpgs(agency, { entryWaitMs: 800 }), pgs);
  assert.equal(presses, 2);
  assert.equal(log.mock.callCount(), 0);
});

test('keeps the signed-in Chrome context while waiting for a manual iPGS+ launch', async t => {
  const log = t.mock.method(console, 'log', () => {});
  const pgs = { url: () => 'https://aiahk-apps.example.test/pgs/index', isClosed: () => false, evaluate: async () => true };
  const pages = [pgs]; // A previous iPGS+ tab must not be mistaken for a fresh proposal.
  let current = 'https://aiahk-blob01-prd.aia.com.hk/agency/zh-hk/home';
  const freshPgs = { ...pgs };
  const agency = {
    url: () => current,
    goto: async url => { current = url; },
    isClosed: () => false,
    context: () => ({ pages: () => pages }),
    getByText: () => ({ first: () => ({ isVisible: async () => false }) }),
    getByRole: () => ({ first: () => ({ isVisible: async () => false, press: async () => {
      assert.match(current, /\/electronic$/);
      setTimeout(() => pages.push(freshPgs), 10);
      throw new Error('入口未就绪');
    } }) }),
  };
  pages.push(agency);
  assert.equal(await openIpgs(agency, { entryWaitMs: 2000 }), freshPgs);
  assert.match(log.mock.calls[0].arguments[0], /IPGS_MANUAL_ENTRY/);
});

test('iPGS+ entry waits for the insured form and recovers in the original Chrome session', async t => {
  const executablePath = findChromeExecutable();
  if (!executablePath) return t.skip('Chrome not installed');
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  for (const [scenario, attempts] of [['503', 2], ['same-tab', 2], ['blank', 2], ['slow', 1], ['persistent', 3]]) {
    await t.test(scenario, async t => {
      const log = t.mock.method(console, 'log', () => {});
      const context = await browser.newContext();
      t.after(() => context.close());
      let launches = 0;
      const target = 'https://aiahk-apps.example.test/pgs/a/#/proposal/index';
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/electronic') {
          const windowName = scenario === 'same-tab' ? '_self' : 'pgs';
          return route.fulfill({ contentType: 'text/html', body: `<a target="${windowName}" href="${target}">iPGS+</a>` });
        }
        if (url.pathname === '/pgs/a/') {
          launches++;
          return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/form.js"></script>' });
        }
        if (url.pathname !== '/form.js') return route.abort();
        if (scenario === 'persistent' || (['503', 'same-tab'].includes(scenario) && launches === 1)) {
          return route.fulfill({ status: 503, contentType: 'application/javascript', body: '' });
        }
        const blank = scenario === 'blank' && launches === 1;
        return route.fulfill({ contentType: 'application/javascript', body: blank ? '' :
          `setTimeout(() => document.querySelector('#root').innerHTML = '<input name="insuredAge">', ${scenario === 'slow' ? 800 : 0})` });
      });
      const agency = await context.newPage();
      await agency.goto('https://portal.example.test/electronic');
      const stale = await context.newPage();
      await stale.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<input name="insuredAge">' }));
      await stale.goto('https://aiahk-apps.example.test/pgs/old');
      const entry = openIpgsForm(agency);
      if (scenario === 'persistent') {
        await assert.rejects(entry, { code: 'IPGS_ENTRY_FAILED' });
      } else {
        const page = await entry;
        assert.equal(page.context(), context);
        assert.notEqual(page, stale);
        assert.equal(await page.locator('[name="insuredAge"]').count(), 1);
      }
      assert.equal(launches, attempts);
      if (scenario !== 'same-tab') assert.equal(agency.isClosed(), false);
      assert.equal(stale.isClosed(), false);
      const messages = log.mock.calls.map(call => call.arguments[0]).join(' ');
      assert.doesNotMatch(messages, /MANUAL|https?:/);
      if (scenario === '503') assert.match(messages, /503/);
    });
  }
});

test('储蓄险直接进入概要首页时不点击下一步，保留提领设置机会', async () => {
  const page = { url: () => 'https://example.test/pgs/a/#/abstract/index' };
  await advanceToSummary(page, 'savings');
});

test('附加契约分流拒绝提领子页、未知跳转及危疾险意外跳步', async () => {
  for (const route of ['/abstract/po', '/abstract/po-result', '/setting/index?next=/abstract/index']) {
    const page = { url: () => 'https://example.test/pgs/a/#' + route };
    await assert.rejects(advanceToSummary(page, 'savings'), { code: 'STEP4_ROUTE_MISMATCH' });
  }
  const page = { url: () => 'https://example.test/pgs/a/#/abstract/index' };
  await assert.rejects(advanceToSummary(page, 'criticalIllness'), { code: 'STEP4_ROUTE_MISMATCH' });
});

test('附加契约只点击一次，进入概要后不多点，误入提领子页则停止', async t => {
  const executablePath = findChromeExecutable();
  if (!executablePath) return t.skip('Chrome not installed');
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<button onclick="window.clicks++; location.hash = window.destination">下一步</button>`);
  await page.evaluate(() => {
    location.hash = '/abstract/index?view=summary';
    window.clicks = 0;
  });
  await advanceToSummary(page, 'savings');
  assert.equal(await page.evaluate(() => window.clicks), 0);
  for (const destination of ['/abstract/index', '/abstract/po']) {
    await page.evaluate(route => {
      location.hash = '/rider/index';
      window.clicks = 0;
      window.destination = route;
    }, destination);
    if (destination === '/abstract/index') {
      await advanceToSummary(page, 'savings');
    } else {
      await assert.rejects(advanceToSummary(page, 'savings'), { code: 'STEP5_ROUTE_MISMATCH' });
    }
    assert.equal(await page.evaluate(() => window.clicks), 1);
  }
});

function runNode(script, args, env = process.env) {
  return spawnSync(process.execPath, [path.join(ROOT, script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
}

test('validates multiple products in both categories without starting Chrome', () => {
  for (const example of [
    'examples/oys2-minor.json',
    'examples/eoys-critical-minor.json',
    'examples/gf-savings-child.json',
    'examples/gf-savings-withdrawal-child.json',
    'examples/gp3-savings-child.json',
  ]) {
    const result = runNode(
      'scripts/generate-proposal.mjs',
      ['--check-params', example],
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PARAMS_OK/);
    assert.doesNotMatch(result.stdout, /独立自动化 Chrome 已启动/);
  }
});

test('rejects invalid savings parameters before starting Chrome', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-pgs-params-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const paramsPath = path.join(directory, 'invalid.json');
  const input = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'examples/gf-savings-child.json'), 'utf8'),
  );
  delete input.annualPremium;
  fs.writeFileSync(paramsPath, JSON.stringify(input));

  const result = runNode(
    'scripts/generate-proposal.mjs',
    ['--check-params', paramsPath],
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PARAMS_INVALID.*annualPremium/);
  assert.doesNotMatch(result.stdout, /独立自动化 Chrome 已启动/);
});

test('requires an explicit savings withdrawal decision before starting Chrome', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-pgs-withdrawal-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const paramsPath = path.join(directory, 'missing-withdrawal.json');
  const input = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'examples/gf-savings-child.json'), 'utf8'),
  );
  delete input.withdrawalPlan;
  fs.writeFileSync(paramsPath, JSON.stringify(input));

  const result = runNode(
    'scripts/generate-proposal.mjs',
    ['--check-params', paramsPath],
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PARAMS_INVALID.*withdrawalPlan\.enabled/);
  assert.doesNotMatch(result.stdout, /独立自动化 Chrome 已启动/);
});

test('rejects an invalid equal-withdrawal range before starting Chrome', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-pgs-withdrawal-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const paramsPath = path.join(directory, 'invalid-withdrawal.json');
  const input = JSON.parse(
    fs.readFileSync(
      path.join(ROOT, 'examples/gf-savings-withdrawal-child.json'),
      'utf8',
    ),
  );
  input.withdrawalPlan.endPolicyYear = 5;
  fs.writeFileSync(paramsPath, JSON.stringify(input));

  const result = runNode(
    'scripts/generate-proposal.mjs',
    ['--check-params', paramsPath],
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PARAMS_INVALID.*endPolicyYear/);
  assert.doesNotMatch(result.stdout, /独立自动化 Chrome 已启动/);
});

test('requires a concrete product instead of defaulting from category', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-pgs-product-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const paramsPath = path.join(directory, 'missing-product.json');
  const input = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'examples/gf-savings-child.json'), 'utf8'),
  );
  delete input.productName;
  delete input.productCode;
  fs.writeFileSync(paramsPath, JSON.stringify(input));

  const result = runNode(
    'scripts/generate-proposal.mjs',
    ['--check-params', paramsPath],
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PARAMS_MISSING.*productName/);
  assert.doesNotMatch(result.stdout, /独立自动化 Chrome 已启动/);
});

test('environment check rejects overlapping profiles without requiring stored credentials', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aia-pgs-env-'));
  t.after(() => fs.rmSync(directory, { recursive: true }));
  const env = {
    ...process.env,
    AIA_PGS_CONFIG_PATH: path.join(directory, 'missing-config.json'),
    AIA_PGS_PROFILE_DIR: resolveDefaultChromeDir(),
  };

  const result = runNode('scripts/setup.mjs', ['--check'], env);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0);
  assert.match(output, /❌ Chrome profile 隔离/);
  assert.doesNotMatch(output, /Agency 用户编号|Agency 密码安全存储/);
  assert.match(output, /处理：/);
  assert.match(output, /SETUP_NOT_READY failed=/);
});
