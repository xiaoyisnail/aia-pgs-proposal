import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

import { findChromeExecutable } from './runtime-platform.mjs';

export class IrrSummaryImageError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'IrrSummaryImageError';
    this.code = code;
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function currencyCode(currency) {
  if (currency.includes('美元')) return 'USD';
  if (currency.includes('港')) return 'HKD';
  if (currency.includes('澳')) return 'MOP';
  if (currency.includes('新加坡')) return 'SGD';
  if (currency.includes('人民')) return 'CNY';
  return currency || '';
}

function formatMoney(value, currency) {
  const amount = new Intl.NumberFormat('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
  return `${currencyCode(currency)} ${amount}`.trim();
}

function formatCompactMoney(value, currency) {
  if (Math.abs(value) < 10_000) return formatMoney(value, currency);
  const amount = new Intl.NumberFormat('zh-CN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(value / 10_000);
  return `${currencyCode(currency)} ${amount} 万`.trim();
}

function formatPercent(value) {
  return `${(value * 100).toFixed(2)}%`;
}

export async function buildStandardHtml(model) {
  const currency = escapeHtml(model.currency);
  const premiumDigits = currencyCode(model.currency) === 'USD' ? 0 : 2;
  const gender = model.insuredGender ? model.insuredGender + (model.insuredAge < 18 ? '孩' : '性') : '';
  const context = [`${model.insuredAge} 岁${gender}`, model.region, `${model.premiumTerm} 年缴`, '不提领']
    .filter(Boolean).join('　·　');
  const format = (value, digits = 0) => value.toLocaleString('en-US', {
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
  const style = await fs.readFile(new URL('../assets/critical-illness-comparison.css', import.meta.url), 'utf8');
  const table = model.tableRows.map(row => `
    <tr class="${row.policyYear === model.breakEvenRow?.policyYear ? 'highlight' : ''}" data-year="${row.policyYear}">
      <th scope="row">第 ${row.policyYear} 年（${row.age} 岁）${row.policyYear === model.breakEvenRow?.policyYear ? '<span class="mark">演示回本年</span>' : ''}</th>
      <td>${format(row.paidPremiumTotal)}</td><td><strong>${format(row.surrenderValueTotal)}</strong></td>
      <td class="rate">${Number.isFinite(row.irr) && row.irr >= 0 ? formatPercent(row.irr) : ''}</td>
    </tr>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>${style}
    main{width:920px;padding:32px 39px 38px}.title{padding-top:30px}h1{font-size:43px}.context{font-size:21px}
    .facts{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:20px}
    .facts div{border:1px solid var(--rule);border-radius:10px;text-align:center;background:#fffdf8;padding:12px 4px}
    .facts span{display:block;font-size:17px;color:#5d4c2d}.facts strong{font-size:27px;color:var(--navy)}
    .section{font-size:29px}.unit{float:right;font:600 17px/39px "PingFang SC",sans-serif;color:#655942}
    .yield thead th{white-space:normal;padding:13px 8px;font-size:18px;background:linear-gradient(115deg,#12384f,#205976);color:#fff}
    .yield thead th:last-child{background:linear-gradient(115deg,#705a34,#806b43)}
    .yield tbody th{font-size:19px;white-space:nowrap}.yield tbody td{font-size:24px;text-align:center}
    .yield .mark{display:block;font-size:14px;color:#6a522e}.yield .rate{font-size:26px;font-weight:710;color:#173d52}
    .yield tbody td:nth-child(3) strong{color:#153c54}
    .method{font-size:17px;line-height:1.55;border-top:1px solid var(--rule);border-radius:8px;margin-top:13px}
    </style><main id="poster"><div class="title"><h1>${escapeHtml(model.title)}｜退保收益与 IRR</h1></div>
    <p class="context">${escapeHtml(context)}</p>
    <section class="facts" aria-label="计划摘要"><div><span>实际年缴基本保费</span><strong>${format(model.annualPremium, premiumDigits)} ${currency}</strong></div>
    <div><span>${model.premiumTerm} 年总基本保费</span><strong>${format(model.totalPremium, premiumDigits)} ${currency}</strong></div>
    <div><span>按演示总额回本</span><strong>${model.breakEvenRow ? '第 ' + model.breakEvenRow.policyYear + ' 年' : '未达到'}</strong></div></section>
    <h2 class="section">关键年度退保金额与年化 IRR（演示） <span class="unit">金额单位：${currency}</span></h2>
    <table class="yield"><colgroup><col style="width:27%"><col style="width:21%"><col style="width:30%"><col style="width:22%"></colgroup>
    <thead><tr><th>保单年度（年末年龄）</th><th>累计基本保费</th><th>年末退保发还总额</th><th>退保 IRR</th></tr></thead>
    <tbody>${table}</tbody></table>
    <p class="method">IRR 按期初缴纳基本保费、当年期末退保计算。</p>
    </main></html>`;
}

function buildWithdrawalHtml(model) {
  const tableRows = model.tableRows.map((row, index) => `
    <tr class="${index % 2 ? 'alternate' : ''}">
      <td><strong>第 ${row.policyYear} 年</strong><span>${row.age} 岁</span></td>
      <td>${escapeHtml(formatCompactMoney(row.surrenderValueAfterWithdrawal, model.currency))}</td>
      <td>${escapeHtml(formatCompactMoney(row.cumulativeWithdrawal, model.currency))}</td>
      <td>${escapeHtml(formatCompactMoney(row.combinedValue, model.currency))}</td>
      <td>${row.growthMultiple.toFixed(2)} 倍</td>
    </tr>
  `).join('');
  const tableHeader = `<tr>
        <th>保单年度（岁数）</th>
        <th>退保发还金额</th>
        <th>累计提取金额</th>
        <th>合计总额</th>
        <th>增长率</th>
      </tr>`;
  const withdrawalPlan = `
    <section class="withdrawal-plan">
      <div>
        <span>提领期间</span>
        <strong>第 ${model.startPolicyYear} 年至第 ${model.endPolicyYear} 年</strong>
      </div>
      <div>
        <span>${model.annualWithdrawalIsConstant ? '每年提取' : '首年提取'}</span>
        <strong>${escapeHtml(formatMoney(model.annualWithdrawal, model.currency))}</strong>
      </div>
      <div>
        <span>占初始总保费</span>
        <strong>${formatPercent(model.withdrawalToPremiumRatio)}</strong>
      </div>
    </section>
  `;
  const withdrawalDetails = `
    <section class="withdrawal-irr">
      <div>
        <span>累计提取总额</span>
        <strong>${escapeHtml(formatCompactMoney(model.totalWithdrawals, model.currency))}</strong>
      </div>
      <div class="irr-result">
        <span>截至第 ${model.lastPolicyYear} 年综合 IRR</span>
        <strong>${model.finalIrr === null ? '-' : formatPercent(model.finalIrr)}</strong>
      </div>
    </section>
  `;
  const note = '计算口径：每个保单年度期初缴付当年保费；每年提取金额及目标年度末“现金提取后之退保发还金额”作为期末现金流。合计总额为累计提取金额加当年退保发还金额。';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: #dfe8eb; }
    body {
      font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC",
        "Source Han Sans SC", "Helvetica Neue", Arial, sans-serif;
      color: #17313a;
    }
    #poster {
      width: 1080px;
      min-height: 1660px;
      padding: 0 54px 48px;
      overflow: hidden;
      --hero-start: #302044;
      --hero-end: #704263;
      --hero-glow: rgba(189, 92, 146, .23);
      --eyebrow: #ffe1f0;
      --table: #823d70;
      --alternate: #f8f0f5;
      --soft-start: #f8ecf4;
      --soft-end: #f0dce9;
      --soft-border: #dfb8cf;
      --soft-text: #71355f;
      background:
        radial-gradient(circle at 92% 4%, var(--hero-glow), transparent 25%),
        linear-gradient(180deg, #fcf8fb 0%, #f5edf3 100%);
    }
    .hero {
      margin: 0 -54px;
      min-height: 270px;
      padding: 54px 66px 42px;
      color: #fff;
      background: linear-gradient(125deg, var(--hero-start), var(--hero-end));
      position: relative;
    }
    .hero::after {
      content: "";
      position: absolute;
      right: -48px;
      bottom: -118px;
      width: 330px;
      height: 330px;
      border: 54px solid rgba(255,255,255,.07);
      border-radius: 50%;
    }
    .eyebrow {
      display: inline-flex;
      padding: 9px 18px;
      border-radius: 999px;
      background: rgba(255,255,255,.14);
      color: var(--eyebrow);
      font-size: 22px;
      font-weight: 700;
      letter-spacing: 1px;
    }
    h1 {
      max-width: 860px;
      margin: 20px 0 10px;
      font-size: 54px;
      line-height: 1.15;
      letter-spacing: -1px;
    }
    .hero-meta {
      margin: 0;
      color: rgba(255,255,255,.82);
      font-size: 26px;
      font-weight: 600;
    }
    .summary {
      display: grid;
      grid-template-columns: 1fr 1.35fr 1.35fr;
      gap: 16px;
      margin-top: -26px;
      position: relative;
      z-index: 2;
    }
    .summary-card {
      min-height: 126px;
      padding: 22px 24px;
      border: 1px solid rgba(30, 95, 91, .12);
      border-radius: 18px;
      background: rgba(255,255,255,.96);
      box-shadow: 0 12px 30px rgba(23, 49, 58, .08);
    }
    .summary-card span {
      display: block;
      margin-bottom: 10px;
      color: #5f777e;
      font-size: 21px;
      font-weight: 700;
    }
    .summary-card strong {
      display: block;
      color: #163b42;
      font-size: 30px;
      line-height: 1.15;
    }
    .section-title {
      display: flex;
      align-items: end;
      justify-content: space-between;
      margin: 42px 0 16px;
    }
    .section-title h2 {
      margin: 0;
      color: #17313a;
      font-size: 32px;
    }
    .section-title span {
      color: #698187;
      font-size: 19px;
    }
    table {
      width: 100%;
      overflow: hidden;
      border-collapse: separate;
      border-spacing: 0;
      border-radius: 18px;
      background: #fff;
      box-shadow: 0 8px 24px rgba(23, 49, 58, .06);
    }
    th {
      padding: 20px 22px;
      color: #fff;
      background: var(--table);
      font-size: 22px;
      text-align: left;
    }
    th:nth-child(2), td:nth-child(2) { text-align: right; }
    th:nth-child(3), td:nth-child(3) { text-align: right; }
    th:nth-child(4), td:nth-child(4) { text-align: right; }
    th:nth-child(5), td:nth-child(5) { text-align: right; }
    td {
      height: 66px;
      padding: 13px 22px;
      border-bottom: 1px solid #dce8e6;
      background: #fff;
      font-size: 24px;
    }
    tr.alternate td { background: var(--alternate); }
    tr:last-child td { border-bottom: 0; }
    td strong { margin-right: 10px; }
    td span { color: #72888c; font-size: 20px; }
    .withdrawal-table th {
      padding: 18px 12px;
      font-size: 19px;
      line-height: 1.25;
    }
    .withdrawal-table td {
      padding: 13px 12px;
      font-size: 20px;
    }
    .withdrawal-table td:first-child { white-space: nowrap; }
    .withdrawal-table td:first-child strong { font-size: 21px; }
    .withdrawal-table td:first-child span { font-size: 17px; }
    .withdrawal-plan {
      display: grid;
      grid-template-columns: 1.15fr 1.2fr 1fr;
      gap: 1px;
      overflow: hidden;
      margin-top: 30px;
      border: 1px solid var(--soft-border);
      border-radius: 18px;
      background: var(--soft-border);
      box-shadow: 0 8px 24px rgba(23, 49, 58, .06);
    }
    .withdrawal-plan div {
      min-height: 110px;
      padding: 20px 22px;
      background: linear-gradient(125deg, var(--soft-start), var(--soft-end));
    }
    .withdrawal-plan span {
      display: block;
      margin-bottom: 9px;
      color: #725c6b;
      font-size: 19px;
      font-weight: 700;
    }
    .withdrawal-plan strong {
      color: var(--soft-text);
      font-size: 25px;
      line-height: 1.2;
    }
    .withdrawal-irr {
      display: grid;
      grid-template-columns: 1fr 1.35fr;
      gap: 18px;
      margin-top: 30px;
    }
    .withdrawal-irr > div {
      min-height: 124px;
      padding: 23px 28px;
      border-radius: 18px;
      background: linear-gradient(125deg, var(--soft-start), var(--soft-end));
      border: 1px solid var(--soft-border);
    }
    .withdrawal-irr span {
      display: block;
      margin-bottom: 8px;
      color: #725c6b;
      font-size: 20px;
      font-weight: 700;
    }
    .withdrawal-irr strong {
      color: var(--soft-text);
      font-size: 32px;
    }
    .withdrawal-irr .irr-result {
      color: #fff;
      background: linear-gradient(125deg, var(--hero-start), var(--hero-end));
      border: 0;
    }
    .withdrawal-irr .irr-result span { color: rgba(255,255,255,.78); }
    .withdrawal-irr .irr-result strong { color: #fff; font-size: 42px; }
    .notice {
      margin: 28px 2px 0;
      color: #60787e;
      font-size: 17px;
      line-height: 1.6;
    }
    .footer {
      display: flex;
      justify-content: space-between;
      margin-top: 24px;
      padding-top: 18px;
      border-top: 1px solid #cdddda;
      color: #71868a;
      font-size: 16px;
    }
  </style>
</head>
<body>
  <main id="poster" class="withdrawal">
    <header class="hero">
      <span class="eyebrow">储蓄险 · 提领数据说明</span>
      <h1>${escapeHtml(model.title)}</h1>
      <p class="hero-meta">受保人投保年龄 ${model.insuredAge} 岁 · ${model.premiumTerm} 年缴 · 总保费 ${escapeHtml(formatCompactMoney(model.totalPremium, model.currency))}</p>
    </header>

    <section class="summary">
      <div class="summary-card"><span>供款年期</span><strong>${model.premiumTerm} 年</strong></div>
      <div class="summary-card"><span>实际年缴保费</span><strong>${escapeHtml(formatMoney(model.annualPremium, model.currency))}</strong></div>
      <div class="summary-card"><span>保费总额</span><strong>${escapeHtml(formatMoney(model.totalPremium, model.currency))}</strong></div>
    </section>

    ${withdrawalPlan}
    <div class="section-title">
      <h2>历年退保价值与累计提取</h2>
      <span>主情景 · 合计总额相对初始总保费</span>
    </div>
    <table class="withdrawal-table">
      <thead>${tableHeader}</thead>
      <tbody>${tableRows}</tbody>
    </table>

    ${withdrawalDetails}

    <p class="notice">${escapeHtml(note)} 金额及 IRR 仅作计划书数据整理。</p>
    <footer class="footer">
      <span>数据来源：${escapeHtml(model.sourceLabel)}</span>
      <span>最后保单年度：第 ${model.lastPolicyYear} 年</span>
    </footer>
  </main>
</body>
</html>`;
}

export async function renderIrrSummaryImage(model, outputPath) {
  const executablePath = findChromeExecutable();
  if (!executablePath) {
    throw new IrrSummaryImageError(
      'IRR_IMAGE_CHROME_NOT_FOUND',
      '未找到 Google Chrome，无法渲染 IRR 说明图',
    );
  }
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const partialPath = `${outputPath}.partial-${process.pid}.png`;
  let browser;
  try {
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ['--hide-scrollbars'],
    });
    const withdrawal = model.variant === 'withdrawal';
    const page = await browser.newPage({
      viewport: { width: withdrawal ? 1080 : 920, height: 1800 },
      deviceScaleFactor: withdrawal ? 1 : 2,
    });
    const html = withdrawal ? buildWithdrawalHtml(model) : await buildStandardHtml(model);
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await page.locator('#poster').screenshot({
      path: partialPath,
      type: 'png',
      animations: 'disabled',
    });
    await fs.rm(outputPath, { force: true });
    await fs.rename(partialPath, outputPath);
  } catch (error) {
    if (error instanceof IrrSummaryImageError) throw error;
    throw new IrrSummaryImageError('IRR_IMAGE_RENDER_FAILED', error.message);
  } finally {
    await browser?.close().catch(() => {});
    await fs.rm(partialPath, { force: true });
  }
  return outputPath;
}
