// Capture the Weibo group-chat image upload request by driving the real chat
// page with Playwright: open the group, attach a file to the composer, send,
// and record every network request (upload endpoint, multipart fields, response).
// Usage: tsx src/tools/capture-upload.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, Response } from 'playwright';
import { launchWeiboContext } from '../weibo/browser.js';
import { loadConfig } from '../config.js';

const log = (msg: string): void => console.log(msg);

const TARGET_GROUP = process.env.CAPTURE_GROUP_ID || '5321415446240304';
const TEST_IMAGE = process.env.CAPTURE_IMAGE || '/tmp/opencode/upload-test.png';

interface CaptureEvent {
  at: string;
  method?: string;
  url?: string;
  status?: number;
  requestPostData?: string | null;
  contentType?: string;
  responseJson?: unknown;
  responseText?: string;
}

const events: CaptureEvent[] = [];
const interesting = /upload|mss|send_message|multipart|file/i;

function now(): string {
  return new Date().toISOString();
}

async function main(): Promise<void> {
  const config = loadConfig();
  const context = await launchWeiboContext(config);
  const page = context.pages()[0] ?? await context.newPage();

  page.on('request', (req) => {
    if (!interesting.test(req.url())) return;
    events.push({
      at: now(),
      method: req.method(),
      url: req.url(),
      contentType: req.headers()['content-type'],
      requestPostData: req.postData()?.slice(0, 2000),
    });
  });

  page.on('response', async (res: Response) => {
    if (!interesting.test(res.url())) return;
    const contentType = res.headers()['content-type'] || '';
    let payload: unknown = undefined;
    let text: string | undefined;
    try {
      if (contentType.includes('json')) {
        payload = await res.json();
      } else {
        text = (await res.text()).slice(0, 1000);
      }
    } catch { /* body read may fail for binary */ }
    const ev = events.findLast((e) => e.url === res.url() && e.status === undefined);
    if (ev) {
      ev.status = res.status();
      ev.responseJson = payload;
      ev.responseText = text;
    } else {
      events.push({ at: now(), method: res.request().method(), url: res.url(), status: res.status(), contentType, responseJson: payload, responseText: text });
    }
  });

  log('navigating to chat...');
  await page.goto('https://api.weibo.com/chat', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => undefined);
  await page.waitForTimeout(6000);

  log(`opening group ${TARGET_GROUP}...`);
  await page.evaluate((gid) => {
    // The web chat stores the active conversation in a known global/route;
    // fall back to clicking a group row whose title matches by gid.
    const els = document.querySelectorAll('[class*="conversation"], [class*="group"]');
    for (const el of els) {
      const text = el.textContent ?? '';
      if (text.includes(gid)) { (el as HTMLElement).click(); return; }
    }
  }, TARGET_GROUP);
  await page.waitForTimeout(3000);

  log('locating file input...');
  const fileInput = page.locator('input[type="file"]').first();
  const count = await fileInput.count();
  log(`file inputs found: ${count}`);
  if (count === 0) {
    // Some builds use a contenteditable composer with a hidden input or a
    // paste path; try to find any input element that accepts files.
    const allInputs = await page.locator('input').count();
    log(`total inputs: ${allInputs}`);
    writeFileSync('/tmp/opencode/upload-capture.json', JSON.stringify(events, null, 2));
    await context.close();
    return;
  }

  log(`attaching ${TEST_IMAGE}...`);
  await fileInput.setInputFiles(TEST_IMAGE);
  await page.waitForTimeout(3000);

  log('pressing Enter to send...');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(5000);

  const out = join('/tmp/opencode/upload-capture.json');
  writeFileSync(out, JSON.stringify(events, null, 2));
  log(`captured ${events.length} events -> ${out}`);
  for (const ev of events) {
    log(`\n${ev.method} ${ev.url} [${ev.status}] ct=${ev.contentType}`);
    if (ev.requestPostData) log(`  POST: ${ev.requestPostData}`);
    if (ev.responseJson) log(`  JSON: ${JSON.stringify(ev.responseJson).slice(0, 800)}`);
    if (ev.responseText) log(`  TEXT: ${ev.responseText.slice(0, 400)}`);
  }

  await context.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
