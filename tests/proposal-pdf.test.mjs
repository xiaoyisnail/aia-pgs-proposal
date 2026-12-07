import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright';
import { captureProposalPdf, verifyProposalPdf } from '../scripts/proposal-pdf.mjs';
import { findChromeExecutable } from '../scripts/runtime-platform.mjs';

// Synthetic first page only. The character map lets PDF.js extract the actual Chinese labels.
function fixture({ age = 42, amount = '81,250', term = '18', savings = false, missing = false } = {}) {
  const cells = [
    [40, 730, '受保人姓名：測試 年齡：' + age], [40, 690, '基本保單'],
    [40, 665, '保障項目'], [savings ? 180 : 270, 660, savings ? '基本金額' : '投保時保額'],
    [435, 665, '保費供款年期'], [40, 638, '示例保單'],
    [savings ? 190 : 280, 638, missing ? '-' : amount],
    ...(savings ? [[280, 638, '99,000']] : []), [380, 638, '2,000'], [460, 638, term],
    [40, 620, '額外保障'], [280, 620, '81,250'], [460, 620, '18'],
  ];
  const chars = [...new Set(cells.flatMap(([, , text]) => Array.from(text)))];
  const hex = (n, width) => n.toString(16).padStart(width, '0');
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Fixture def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
${chars.length} beginbfchar\n${chars.map((c, i) => `<${hex(33 + i, 2)}> <${hex(c.charCodeAt(0), 4)}>`).join('\n')}
endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
  const content = cells.map(([x, y, text]) => `BT /F 9 Tf ${x} ${y} Td <${Array.from(text, c => hex(33 + chars.indexOf(c), 2)).join('')}> Tj ET`).join('\n')
    + '\n%' + ' synthetic padding '.repeat(600);
  const stream = content => `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>', stream(content), stream(cmap),
  ];
  let file = '%PDF-1.4\n';
  const xref = objects.map((obj, i) => {
    const offset = file.length;
    file += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  return Buffer.from(file + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF`);
}

const expected = { productType: 'criticalIllness', age: 42, sumAssured: 81250, premiumTerm: 18 };

test('checks age, base amount and payment term from real PDF text before accepting bytes', async () => {
  assert.deepEqual(await verifyProposalPdf(fixture(), expected), { age: 42, sumAssured: 81250, premiumTerm: 18 });
  for (const fields of [{ age: 9 }, { amount: '42,000' }, { term: '23' }]) {
    await assert.rejects(verifyProposalPdf(fixture(fields), expected), { code: 'PDF_CASE_MISMATCH' });
  }
  await assert.rejects(verifyProposalPdf(fixture({ missing: true }), expected), { code: 'PDF_COVER_UNREADABLE' });
  await assert.rejects(verifyProposalPdf(Buffer.from('%PDF-'), expected), { code: 'PDF_INVALID' });
  assert.equal((await verifyProposalPdf(fixture({ savings: true }), { ...expected, productType: 'savings' })).sumAssured, 81250);
  await assert.rejects(verifyProposalPdf(fixture({ savings: true }), { ...expected, productType: 'savings', sumAssured: 99000 }), { code: 'PDF_CASE_MISMATCH' });
});

function fakePreview(t, initial, onReopen) {
  const page = new EventEmitter(), context = new EventEmitter(), priorPage = new EventEmitter();
  const result = 'https://portal.example.test/result/', preview = 'https://portal.example.test/viewPdf/current';
  let url = result, opened = 0, backed = 0, closed = false, bytes = initial;
  let front = 0;
  const frame = {
    url: () => 'https://portal.example.test/viewer.html',
    evaluate: async () => ({ key: '', data: bytes.toString('base64') }),
    locator: selector => { assert.equal(selector, '#download'); return { isVisible: async () => false }; },
  };
  Object.assign(page, {
    url: () => url, isClosed: () => closed, frames: () => url === preview ? [frame] : [],
    getByRole: (_role, { name }) => ({ first: () => name.test('返回')
      ? { isVisible: async () => url === preview, click: async () => { backed++; url = result; } }
      : { click: async () => { assert.equal(url, result); url = preview; if (++opened === 2) bytes = onReopen(); } } }),
    waitForURL: async expectedUrl => assert.equal(url, expectedUrl),
    getByText: () => ({ first: () => ({ isVisible: async () => false }) }),
    bringToFront: async () => { front++; setTimeout(() => { closed = true; }, 0); },
  });
  Object.assign(priorPage, { isClosed: () => false, frames: () => assert.fail('previous page must not be read') });
  context.pages = () => [priorPage, page];
  t.mock.method(console, 'log', () => {});
  return { context, page, counts: () => ({ opened, backed, front, listeners: context.listenerCount('response') + page.listenerCount('download') }) };
}

test('stale preview is rejected and replacement comes from reopening in the same page', async t => {
  const old = fixture({ age: 9 }), fresh = fixture();
  const { context, page, counts } = fakePreview(t, old, () => Buffer.from(fresh));
  const bytes = await captureProposalPdf(context, page, expected, { attemptMs: 1, pollMs: 1 });
  assert.deepEqual(bytes, fresh);
  assert.deepEqual(counts(), { opened: 2, backed: 1, front: 0, listeners: 0 });
});

test('repeated mismatch hands off in place and rejects when user closes the tab', async t => {
  const old = fixture({ age: 9 });
  const { context, page, counts } = fakePreview(t, old, () => old);
  await assert.rejects(captureProposalPdf(context, page, expected, { attemptMs: 1, pollMs: 1 }), { code: 'PDF_RETRY_WINDOW_CLOSED' });
  assert.deepEqual(counts(), { opened: 2, backed: 1, front: 1, listeners: 0 });
});

test('Chrome reopens a stale preview by clicking the UI in the same session', async t => {
  const executablePath = findChromeExecutable();
  if (!executablePath) return t.skip('Chrome not installed');
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const fresh = fixture(), stale = fixture({ age: 9 });
  let opened = 0;
  await page.route('https://proposal.example.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    let html = '<button onclick="location.href=\'/viewPdf/current\'">檢視詳盡建議書</button>';
    if (path === '/viewPdf/current') {
      opened++;
      html = '<button onclick="location.href=\'/result\'">返回</button><iframe src="/viewer.html"></iframe>';
    }
    if (path === '/viewer.html') {
      const encoded = (opened === 1 ? stale : fresh).toString('base64');
      html = `<script>window.PDFViewerApplication={pdfDocument:{numPages:1,loadingTask:{docId:'test-${opened}'},getData:async()=>Uint8Array.from(atob('${encoded}'),c=>c.charCodeAt(0))}}</script>`;
    }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
  });
  await page.goto('https://proposal.example.test/result');
  assert.deepEqual(await captureProposalPdf(page.context(), page, expected, { attemptMs: 1000, pollMs: 25 }), fresh);
  assert.equal(opened, 2);
  assert.deepEqual(page.context().pages(), [page]);
});
