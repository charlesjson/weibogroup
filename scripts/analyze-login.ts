/**
 * One-shot recon for the weibo.com login flow. Not part of the running services —
 * it captures the real DOM selectors (QR image, password tab, inputs, iframes,
 * SUB-cookie timing) that the collector onboarding flow drives.
 *
 *   npx tsx scripts/analyze-login.ts            # headless, dumps selectors
 *   npx tsx scripts/analyze-login.ts --headed   # visible browser (local only)
 */
import { chromium, type Frame } from 'playwright';

const HEADED: boolean = process.argv.includes('--headed');

// Passed to evaluate() as a STRING so tsx/esbuild never rewrites it (avoids the
// `__name is not defined` helper injection inside the page context).
const EXTRACT_EXPR = `(() => {
  const pick = (el) => ({
    tag: el.tagName.toLowerCase(),
    id: el.id || undefined,
    cls: typeof el.className === 'string' ? el.className.slice(0, 80) : undefined,
    name: el.getAttribute('name') || undefined,
    type: el.getAttribute('type') || undefined,
    ph: el.getAttribute('placeholder') || undefined,
    src: (el.getAttribute('src') || '').slice(0, 120) || undefined,
    alt: el.getAttribute('alt') || undefined,
    text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40) || undefined,
  });
  const q = (sel) => Array.from(document.querySelectorAll(sel)).map(pick);
  return {
    title: document.title,
    qrImgs: q('img').filter((i) => /qr|code|scan/i.test(JSON.stringify(i))).slice(0, 10),
    imgSample: q('img').slice(0, 8),
    canvases: q('canvas'),
    inputs: q('input'),
    tabsButtons: q('button, a[role=button], [class*=tab]').filter((b) => b.text).slice(0, 25),
    forms: Array.from(document.querySelectorAll('form')).map((f) => f.getAttribute('action') || '(no action)'),
    iframes: Array.from(document.querySelectorAll('iframe')).map((f) => f.getAttribute('src') || '(no src)'),
    qrHint: q('[class*=qr],[class*=QR],[class*=scan],[id*=qr],[id*=QR]').slice(0, 12),
    loginHint: q('[class*=login],[class*=Login],[class*=signin]').slice(0, 12),
  };
})()` satisfies string;

async function dumpFrame(frame: Frame, label: string): Promise<void> {
  console.log(`\n===== FRAME [${label}] url=${frame.url()} =====`);
  const info: unknown = await frame.evaluate(EXTRACT_EXPR).catch((e) => ({ error: String(e) }));
  console.log(JSON.stringify(info, null, 2));
}

async function main(): Promise<void> {
  const browser: Awaited<ReturnType<typeof chromium.launch>> = await chromium.launch({
    headless: !HEADED,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const ctx: Awaited<ReturnType<typeof browser.newContext>> = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
  });
  const page: Awaited<ReturnType<typeof ctx.newPage>> = await ctx.newPage();

  for (const url of ['https://weibo.com/', 'https://passport.weibo.com/sso/signin']) {
    console.log(`\n\n#################### NAVIGATE ${url} ####################`);
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(6000);
      console.log('landed url:', page.url());
      await dumpFrame(page.mainFrame(), 'main');
      for (const f of page.frames()) {
        if (f === page.mainFrame()) continue;
        await dumpFrame(f, 'iframe');
      }
      console.log('\ncookies:', (await ctx.cookies()).map((c) => c.name).join(', '));
    } catch (e: unknown) {
      console.log('NAV ERROR', String(e));
    }
  }
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
