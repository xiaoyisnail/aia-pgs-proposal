import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildCoverageModel, buildCoverageHtml, renderCoverageImage } from '../scripts/compare-coverage.mjs';
import { findChromeExecutable } from '../scripts/runtime-platform.mjs';

function fixture({ base = 32000, premium = 500, name = '测试占位甲', age = 58, gender = '女',
  product = '测试危疾计划', currency = '美元', years = 42, term = 18, lowSurrender = false } = {}) {
  return [{
    text: `友邦保险受保人姓名：${name}年龄：${age}性别：${gender}保单货币：${currency}`,
    cells: [['计划：', `${product}（${term} 年缴费）`], ['基本保单'], [product, String(base), String(premium), String(term), '终身'], ['附加契约']],
  }, {
    text: '详细说明退保发还金额严重疾病赔偿身故赔偿(A)+(B)(C)(D)(C)+(D)',
    cells: Array.from({ length: years }, (_, i) => {
      const year = i + 1, surrender = year < 20 ? year * 50 : year === 20 && lowSurrender ? 100 : base + year * 1000;
      return [age + year, year, Math.min(year, term) * premium, surrender, 0, surrender, base, 0, base].map(String);
    }),
  }];
}

test('sorts the two coverage amounts and independently hides negative IRR, not the amounts', () => {
  const low = fixture(), high = fixture({ base: 52000, premium: 1000, lowSurrender: true });
  const model = buildCoverageModel(high, low, 6.4);
  assert.equal(model.left.base, 32000);
  assert.equal(model.right.base, 52000);
  assert.deepEqual(model.rows.map(r => [r.year, r.age]), [[10, 68], [20, 78], [30, 88], [35, 93], [40, 98], [42, 100]]);
  assert.equal(model.rows[0].low.irr, null);
  assert.equal(model.rows[0].high.irr, null);
  assert.ok(model.rows[1].low.irr > 0);
  assert.deepEqual(model.rows[1].high, { surrender: 100, claim: 52000, irr: null });
  const html = buildCoverageHtml(model);
  const rows = [...html.matchAll(/<tr><th scope="row">第 \d+ 年[\s\S]*?<\/tr>/g)].map(m => m[0]);
  assert.doesNotMatch(rows[0], /class="irr"/);
  assert.equal((rows[1].match(/class="irr"/g) || []).length, 1);
  assert.match(rows[1], /<strong>100<\/strong><span class="rmb">约 0\.06 万元/);
  assert.match(html, /<strong>500\.00 美元<\/strong><span class="rmb">约 0\.32 万元/);
  assert.match(html, /<strong>9,000\.00 美元<\/strong><span class="rmb">约 5\.76 万元/);
  assert.match(html, /折算汇率：1 美元 = 6\.4 元人民币。/);
  assert.equal((html.match(/class="rmb"/g) || []).length, 4 + 4 * model.rows.length);
  assert.doesNotMatch(html, /测试占位甲|负\s*IRR|IRR\s*按|差额|倍数/);
  const changed = buildCoverageModel(low, high, 7.2);
  assert.deepEqual(changed.rows, model.rows);
  assert.match(buildCoverageHtml(changed), /<strong>500\.00 美元<\/strong><span class="rmb">约 0\.36 万元/);
});

test('rejects missing or mismatched identity, same coverage, incompatible currencies and invalid rates', () => {
  const low = fixture();
  for (const fields of [{ name: '' }, { name: '测试占位乙' }, { age: 56 }, { gender: '男' }]) {
    assert.throws(() => buildCoverageModel(low, fixture({ base: 52000, ...fields }), 6), /COVERAGE_INSURED_MISMATCH/);
  }
  assert.throws(() => buildCoverageModel(low, fixture(), 6), /COVERAGE_SAME_COVERAGE/);
  assert.throws(() => buildCoverageModel(low, fixture({ base: 52000, currency: '港元' }), 6), /COVERAGE_CURRENCY_MISMATCH/);
  assert.throws(() => buildCoverageModel(low, fixture({ base: 52000 }), Infinity), /COVERAGE_FX_REQUIRED/);
});

test('uses the last common year and shows each term and product when they differ', () => {
  const model = buildCoverageModel(fixture({ currency: '港元' }), fixture({ base: 60000,
    term: 20, product: '第二个测试计划', currency: '港元', years: 36 }), .9);
  assert.deepEqual(model.rows.map(r => r.year), [10, 20, 30, 35, 36]);
  const html = buildCoverageHtml(model);
  assert.match(html, /<th scope="row">缴费期<\/th><td><strong>18 年缴<\/strong><\/td><td><strong>20 年缴/);
  assert.match(html, /第二个测试计划/);
  assert.match(html, /1 港元 = 0\.9 元人民币/);
});

test('validates CLI rate before reading PDF files', () => {
  const script = new URL('../scripts/compare-coverage.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(script), '--fx', '0', 'fake.pdf', 'fake2.pdf'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /COVERAGE_FX_REQUIRED/);
});

test('locally renders one PNG and refuses to overwrite it', async t => {
  if (!findChromeExecutable()) return t.skip('Chrome not installed');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coverage-comparison-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  const output = path.join(dir, 'two-coverages.png');
  const model = buildCoverageModel(fixture(), fixture({ base: 52000 }), 6);
  await renderCoverageImage(model, output);
  const png = await fs.readFile(output);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.ok(png.length > 10_000);
  await assert.rejects(renderCoverageImage(model, output), /COVERAGE_OUTPUT_EXISTS/);
  assert.deepEqual(await fs.readdir(dir), ['two-coverages.png']);
});
