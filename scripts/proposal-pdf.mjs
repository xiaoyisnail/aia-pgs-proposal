import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { groupTextRows } from './irr-report.mjs';
import { LoginError } from './login-agency.mjs';
import { toSimplified } from './proposal-files.mjs';

const compact = text => toSimplified(text).replace(/\s+/g, '');
const rowText = row => compact(row.cells.map(c => c.text).join(''));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const number = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;
const numeric = text => text && number.test(text) ? Number(text.replaceAll(',', '')) : NaN;
const details = /^(?:檢視)?詳盡建議書$|^(?:检视|查看)?详尽建议书$|^View Detailed.*$/i;

export const PDF_RETRY_CLOSED_EXIT_CODE = 3;

export function readProposalCover(rows, productType) {
  const start = rows.findIndex(row => /^(?:[（(]i[）)])?基本保单$/i.test(rowText(row)));
  const ageMatches = rows.slice(0, Math.max(0, start)).flatMap(row => {
    const age = rowText(row).match(/受保人(?:姓名)?[：:].*?年龄[：:](\d+)(?!\d)/)?.[1];
    return age === undefined ? [] : [Number(age)];
  });
  const section = rows.slice(start + 1);
  const next = section.findIndex(row => /附加契约|保障摘要/.test(rowText(row)));
  const table = (next < 0 ? section : section.slice(0, next)).slice(0, 14);
  const headers = table.flatMap(row => row.cells.map(c => ({ ...c, y: row.y, text: compact(c.text) })));
  const amount = headers.find(c => productType === 'savings' ? /^基本金额$/.test(c.text) : /^投保时保额$/.test(c.text));
  const term = headers.find(c => /^保费供款年期$/.test(c.text));
  // The first data row belongs to the basic policy. Do not scan later riders for a matching value.
  const primary = amount && term && table.find(row => row.y < Math.min(amount.y, term.y)
    && Math.min(amount.y, term.y) - row.y < 48 && row.cells.some(c => number.test(c.text)));
  const column = header => primary?.cells.filter(c => Math.abs(c.x - header.x) <= 36)
    .sort((a, b) => Math.abs(a.x - header.x) - Math.abs(b.x - header.x))[0]?.text;
  const age = ageMatches[0], sumAssured = primary ? numeric(column(amount)) : NaN;
  const premiumTerm = primary ? numeric(column(term)) : NaN;
  if (start < 0 || ageMatches.length !== 1 || !Number.isInteger(age) || age > 120
      || !(sumAssured > 0) || !Number.isInteger(premiumTerm) || premiumTerm <= 0) {
    throw new LoginError('PDF_COVER_UNREADABLE', '无法从 PDF 首页的受保人及基本保单栏准确读取年龄、保额或缴费期');
  }
  return { age, sumAssured, premiumTerm };
}

export async function verifyProposalPdf(bytes, expected) {
  if (bytes.length < 10_000 || bytes.subarray(0, 5).toString() !== '%PDF-') {
    throw new LoginError('PDF_INVALID', '文件头无效或 PDF 过小');
  }
  const task = getDocument({ data: new Uint8Array(bytes) });
  try {
    const page = await (await task.promise).getPage(1);
    const actual = readProposalCover(groupTextRows((await page.getTextContent()).items), expected.productType);
    const mismatch = Object.keys(actual).filter(field => actual[field] !== expected[field]);
    if (mismatch.length) throw new LoginError('PDF_CASE_MISMATCH', `首页与本次方案不符：${mismatch.join('、')}`);
    return actual;
  } catch (error) {
    if (error instanceof LoginError) throw error;
    throw new LoginError('PDF_COVER_UNREADABLE', '无法读取 PDF 首页正文');
  } finally { await task.destroy().catch(() => {}); }
}

export async function captureProposalPdf(context, page, expected, { attemptMs = 60_000, pollMs = 500 } = {}) {
  const originalPages = new Set(context.pages());
  const eligible = candidate => candidate === page || !originalPages.has(candidate);
  const watched = new Set(), seen = new Set(), documents = new WeakMap();
  let accepted, rejected;
  const consider = async bytes => {
    if (accepted || !bytes || bytes.length < 10_000 || bytes.subarray(0, 5).toString() !== '%PDF-') return;
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (seen.has(hash)) return;
    seen.add(hash);
    try {
      await verifyProposalPdf(bytes, expected);
      accepted ??= bytes;
    } catch (error) {
      rejected = error;
      console.log(error.message);
    }
  };
  const onDownload = async download => {
    const file = await download.path().catch(() => null);
    if (file) await consider(await fs.readFile(file).catch(() => null));
  };
  const watch = candidate => {
    if (!eligible(candidate) || watched.has(candidate)) return;
    watched.add(candidate);
    candidate.on('download', onDownload);
  };
  const onResponse = async response => {
    const type = response.headers()['content-type'] || '';
    if (!response.ok() || (!/pdf|octet-stream/i.test(type)
      && !(/json|text/i.test(type) && /pdf|proposal|illustration|report/i.test(response.url())))) return;
    try {
      if (!eligible(response.frame().page())) return;
      const body = await response.body();
      const encoded = /json|text/i.test(type) && body.toString('utf8').match(/JVBERi0[A-Za-z0-9+/=]{1000,}/)?.[0];
      await consider(encoded ? Buffer.from(encoded, 'base64') : body);
    } catch { /* Another candidate may still be readable. */ }
  };
  const entry = page.getByRole('button', { name: details }).first();
  const resultUrl = page.url();
  const reopen = async () => {
    if (page.url() !== resultUrl) {
      if (!/\/viewPdf\//i.test(page.url())) return false;
      const backName = /^(返回|Back)$/i;
      let back = page.getByRole('button', { name: backName }).first();
      if (!await back.isVisible()) back = page.getByRole('link', { name: backName }).first();
      if (!await back.isVisible()) return false;
      await back.click({ timeout: 5000 });
      await page.waitForURL(resultUrl, { timeout: 8000 });
    }
    await entry.click({ timeout: 8000 });
    return true;
  };

  context.on('response', onResponse);
  context.on('page', watch);
  watch(page);
  try {
    await entry.click({ timeout: 15_000 });
    let deadline = Date.now() + attemptMs;
    let retried = false, choseFull = false, usedDownload = false, waitingForUser = false;
    while (!accepted && !page.isClosed()) {
      let loadedViewer = false;
      let downloadControl;
      for (const candidate of context.pages().filter(p => eligible(p) && !p.isClosed())) {
        for (const frame of candidate.frames().filter(f => /viewer\.html|pdfjs/i.test(f.url()))) {
          const result = await frame.evaluate(async previous => {
            const doc = window.PDFViewerApplication?.pdfDocument;
            if (!doc?.numPages) return null;
            const key = doc.loadingTask?.docId || '';
            if (key && key === previous) return { key };
            const bytes = await doc.getData();
            let binary = '';
            for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
            return { key, data: btoa(binary) };
          }, documents.get(frame) || '').catch(() => null);
          if (result) {
            loadedViewer = true;
            documents.set(frame, result.key);
          }
          if (result?.data) await consider(Buffer.from(result.data, 'base64'));
          downloadControl ??= frame.locator('#download');
        }
      }
      if (accepted) break;
      if (!choseFull && (!loadedViewer || rejected)) {
        const full = page.getByText(/^(完整版|完整版本|Full Version)$/i, { exact: true }).first();
        if (await full.isVisible().catch(() => false)) {
          choseFull = true;
          await full.click({ timeout: 5000 }).catch(() => {});
        }
      }
      if (!usedDownload && !loadedViewer && downloadControl && Date.now() > deadline - attemptMs / 2
          && await downloadControl.isVisible().catch(() => false)) {
        usedDownload = true;
        await downloadControl.click({ timeout: 5000 }).catch(() => {});
      }
      if (!waitingForUser && Date.now() >= deadline) {
        if (!rejected) throw new LoginError('PDF_VIEWER_TIMEOUT', 'PDF 预览页未返回可读取的 PDF');
        if (!retried) {
          retried = true;
          console.log('PDF_RETRY_SAME_WINDOW PDF 正文未通过，尝试在同一个 iPGS+ 窗口重新打开完整版');
          if (await reopen().catch(() => false)) {
            choseFull = usedDownload = false;
            deadline = Date.now() + attemptMs;
            continue;
          }
        }
        waitingForUser = true;
        console.log('PDF_MANUAL_RETRY 请在当前 iPGS+ 窗口重新打开完整版；脚本会继续核对，无需重新扫码。关闭该标签页可停止。');
        await page.bringToFront().catch(() => {});
      }
      await sleep(pollMs);
    }
    if (accepted) return accepted;
    throw new LoginError('PDF_RETRY_WINDOW_CLOSED', '当前 iPGS+ 标签页已关闭，未保存不符的 PDF');
  } finally {
    context.off('response', onResponse);
    context.off('page', watch);
    for (const candidate of watched) candidate.off('download', onDownload);
  }
}
