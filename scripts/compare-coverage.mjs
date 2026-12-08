import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { parseHongKongComparison, readPages } from './compare-critical-illness.mjs';
import { comparisonYears } from './critical-illness-comparison-image.mjs';
import { calculateIrr } from './irr-report.mjs';
import { findChromeExecutable } from './runtime-platform.mjs';

const style = readFileSync(new URL('../assets/critical-illness-comparison.css', import.meta.url), 'utf8');
const amount = (value, digits = 0) => value.toLocaleString('en-US', {
  minimumFractionDigits: digits, maximumFractionDigits: digits,
});
const escape = text => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fail = (code, message) => { throw new Error(`COVERAGE_${code}: ${message}`); };

export function buildCoverageModel(first, second, rate) {
  if (!Number.isFinite(rate) || rate <= 0) fail('FX_REQUIRED', '请指定 1 单位保单币种可兑换的人民币金额');
  const insured = pages => pages[0]?.text.match(/受保人姓名[：:]([^：:]+?)年龄[：:]\d+/)?.[1].toUpperCase();
  const name = insured(first);
  if (!name || !/[\p{L}\p{N}]/u.test(name) || name !== insured(second)) {
    fail('INSURED_MISMATCH', '不能从首页确认两份 PDF 的受保人姓名一致');
  }
  const [left, right] = [first, second].map(parseHongKongComparison).sort((a, b) => a.base - b.base);
  const identity = plan => plan.profile.split(' · ')[0];
  if (identity(left) !== identity(right)) fail('INSURED_MISMATCH', '两份 PDF 的受保年龄或性别不一致');
  if (left.currency !== right.currency) fail('CURRENCY_MISMATCH', '两份 PDF 必须使用同一保单币种');
  if (left.base === right.base) fail('SAME_COVERAGE', '请提供基本保额不同的两份 PDF');

  const scenario = (plan, year) => {
    const { claim, surrender } = plan.rows[year - 1];
    const irr = calculateIrr([...plan.rows.slice(0, year).map(row => -row.premium), surrender]);
    return { surrender, claim, irr: irr !== null && irr >= 0 ? irr : null };
  };
  const rows = comparisonYears(left, right).map(year => ({ year, age: left.age + year,
    low: scenario(left, year), high: scenario(right, year) }));
  return { left, right, profile: identity(left), rows, rate };
}

export function buildCoverageHtml({ left, right, profile, rows, rate }) {
  const { currency } = left;
  const sameTerm = left.term === right.term;
  const sameProduct = left.product === right.product;
  const planLabel = plan => escape(plan.product.replace(/保险计划(?=\d+$)/, ' '));
  const yuan = value => `<span class="rmb">约 ${amount(value * rate / 10_000, 2)} 万元</span>`;
  const money = (value, withRmb) => `<strong>${amount(value, withRmb ? 2 : 0)} ${currency}</strong>${withRmb ? yuan(value) : ''}`;
  const header = plan => `${amount(plan.base)} ${currency}保额`;
  const summary = (label, render) => `<tr><th scope="row">${label}</th><td>${render(left)}</td><td>${render(right)}</td></tr>`;
  const extra = plan => plan.upgrade ? money(plan.upgrade.amount) : '—';
  const period = plan => plan.upgrade?.label.match(/^首 (\d+) /)?.[1];
  const commonPeriod = period(left) && period(left) === period(right) ? period(left) : null;
  const summaryRows = [
    ...(!sameProduct ? [summary('产品', plan => `<strong>${planLabel(plan)}</strong>`)] : []),
    summary('基本保额', plan => money(plan.base)),
    ...(left.upgrade || right.upgrade ? [summary(commonPeriod ? `首 ${commonPeriod} 年额外保障` : '额外保障', plan =>
      extra(plan) + (!commonPeriod && period(plan) ? `<span class="rmb">首 ${period(plan)} 年</span>` : ''))] : []),
    ...(!sameTerm ? [summary('缴费期', plan => `<strong>${plan.term} 年缴</strong>`)] : []),
    summary('基本年缴保费', plan => money(plan.rows[0].premium, true)),
    summary(sameTerm ? `${left.term} 年总基本保费` : '总基本保费', plan => money(plan.rows.at(-1).paid, true)),
  ].join('');
  const series = ({ surrender, claim, irr }) => `<td><strong>${amount(surrender)}</strong>${yuan(surrender)}${irr === null ? ''
    : `<span class="irr">IRR ${(irr * 100).toFixed(2)}%</span>`}</td><td><strong>${amount(claim)}</strong>${yuan(claim)}</td>`;
  const bodyRows = rows.map(({ year, age, low, high }) =>
    `<tr><th scope="row">第 ${year} 年（${age} 岁）</th>${series(low)}${series(high)}</tr>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>${style}
    main{width:1050px;padding:32px 38px 34px}.title{padding-top:28px}h1{font-size:44px}.context{font-size:22px}
    .overview thead th,.long thead tr:first-child th{font-size:24px}.overview tbody th,.overview tbody td{font-size:22px}
    .overview tbody td,.long tbody td{text-align:center}.long thead tr:nth-child(2) th,.long tbody th{font-size:20px}
    .long tbody td{font-size:26px}.long .irr{font-size:20px}.rmb{display:block;font-size:19px;color:#53656b;font-weight:500;line-height:1.35}
    .long tbody td:nth-child(4) strong{color:#634b2b}
    .long tbody td:nth-child(4),.long thead tr:nth-child(2) th:nth-child(3){border-left:2px solid #d9c8a3}
    .method{font-size:16px}.section{font-size:29px}.unit{float:right;font:600 18px/39px "PingFang SC",sans-serif;color:#655942}
    </style><main>
    <div class="title"><h1>${sameProduct ? planLabel(left) : '重疾险'}｜两档保额计划</h1></div>
    <p class="context">${escape(profile)}${sameTerm ? `　·　${left.term} 年缴` : ''}</p>
    <table class="overview"><colgroup><col style="width:28%"><col style="width:36%"><col style="width:36%"></colgroup>
    <thead><tr><th>项目</th><th class="hk">${header(left)}</th><th class="cn">${header(right)}</th></tr></thead><tbody>${summaryRows}</tbody></table>
    <h2 class="section">历年保障、退保金额与 IRR <span class="unit">上行${currency} · 下行人民币万元</span></h2>
    <p class="method">折算汇率：1 ${currency} = ${rate} 元人民币。</p>
    <table class="long"><colgroup><col style="width:20%"><col span="4" style="width:20%"></colgroup>
    <thead><tr><th></th><th colspan="2" class="hk">${header(left)}</th><th colspan="2" class="cn">${header(right)}</th></tr>
    <tr><th>年度（年末年龄）</th><th>退保发还总额</th><th>危疾／身故赔偿总额</th><th>退保发还总额</th><th>危疾／身故赔偿总额</th></tr></thead>
    <tbody>${bodyRows}</tbody></table></main></html>`;
}

export async function renderCoverageImage(model, output) {
  if (await fs.lstat(output).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
    fail('OUTPUT_EXISTS', '输出图片已存在，请用 --output 指定不同路径');
  }
  const executablePath = findChromeExecutable();
  if (!executablePath) fail('CHROME_NOT_FOUND', '请安装正式版 Google Chrome');
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1050, height: 2100 }, deviceScaleFactor: 2 });
    await page.setContent(buildCoverageHtml(model));
    await page.evaluate(() => document.fonts.ready);
    if (await page.locator('th,td,h1,.section,.context').evaluateAll(nodes => nodes.some(n => n.scrollWidth > n.clientWidth + 1))) {
      fail('IMAGE_OVERFLOW', '文字超出图片版心，请核对输入字段');
    }
    const image = await page.locator('main').screenshot({ animations: 'disabled' });
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, image, { flag: 'wx' });
  } finally { await browser.close(); }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true,
    options: { fx: { type: 'string' }, output: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('npm run compare:coverage -- --fx <1 单位保单币种兑人民币> [--output "两档保额.png"] "计划书1.pdf" "计划书2.pdf"');
    return;
  }
  const rate = Number(values.fx);
  if (!/^\d+(?:\.\d+)?$/.test(values.fx || '') || !Number.isFinite(rate) || rate <= 0) fail('FX_REQUIRED', '用 --fx 指定有效汇率');
  if (positionals.length !== 2 || positionals.some(file => !/\.pdf$/i.test(file))) fail('INPUT_REQUIRED', '请提供同一受保人的两份香港友邦重疾险 PDF');
  const inputs = positionals.map(file => path.resolve(file));
  const source = path.parse(inputs[0]);
  const output = path.resolve(values.output || path.join(source.dir, `${source.name}_两档保额图.png`));
  if (!/\.png$/i.test(output)) fail('OUTPUT_INVALID', '输出必须以 .png 结尾');
  const [first, second] = await Promise.all(inputs.map(readPages));
  await renderCoverageImage(buildCoverageModel(first, second, rate), output);
  console.log(`COVERAGE_COMPARISON_OK ${output}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
