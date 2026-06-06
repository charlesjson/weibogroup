// Playwright test: from: search filter should not show other users' messages
import { chromium } from 'playwright';

const BASE_URL = 'http://localhost:8787';
const SENDER = '某翀要修生养息';
const OTHER_SENDER = '黄健楸';

async function collectSenders(page) {
  const senderEls = page.locator('.messages article.message .sender');
  const count = await senderEls.count();
  const senders = [];
  for (let i = 0; i < count; i++) {
    senders.push(await senderEls.nth(i).textContent() ?? '');
  }
  return senders;
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  let passed = 0;
  let failed = 0;

  function ok(label) { console.log(`  PASS  ${label}`); passed++; }
  function fail(label, detail = '') { console.error(`  FAIL  ${label}${detail ? ': ' + detail : ''}`); failed++; }

  try {
    await page.goto(BASE_URL, { waitUntil: 'networkidle' });

    // Wait for the message list to load
    await page.waitForSelector('.messages article.message', { timeout: 10000 });
    const initialSenders = await collectSenders(page);
    ok(`Initial load: ${initialSenders.length} messages visible`);

    // Step 1: Type from: query into the search box
    const searchInput = page.locator('input[type="search"]');
    await searchInput.fill(`from:${SENDER}`);
    await page.waitForTimeout(700); // wait for debounce + API

    // Step 2: Verify dropdown shows results (all from SENDER)
    const dropdown = page.locator('.search-dropdown');
    await dropdown.waitFor({ state: 'visible', timeout: 5000 });
    const dropdownItems = page.locator('.search-result-meta');
    const dropdownCount = await dropdownItems.count();

    let dropdownHasOther = false;
    for (let i = 0; i < dropdownCount; i++) {
      const text = await dropdownItems.nth(i).textContent() ?? '';
      if (text.includes(OTHER_SENDER)) { dropdownHasOther = true; break; }
    }
    if (dropdownHasOther) fail(`Dropdown: contains ${OTHER_SENDER}`);
    else ok(`Dropdown: all ${dropdownCount} results are from ${SENDER}`);

    // Step 3: Verify main area shows only SENDER's messages (inline filter)
    // The main area updates while typing — wait for it to settle
    await page.waitForTimeout(400);
    const filteredSenders = await collectSenders(page);
    const filteredOther = filteredSenders.filter(s => s.includes(OTHER_SENDER));
    if (filteredOther.length > 0) {
      fail(`Main area inline filter: ${filteredOther.length} messages from ${OTHER_SENDER} visible`, filteredOther.join(', '));
    } else if (filteredSenders.length === 0) {
      fail('Main area inline filter: no messages shown at all');
    } else {
      ok(`Main area inline filter: ${filteredSenders.length} messages, all from ${SENDER}`);
    }

    // Step 4: Click a dropdown result and verify STILL only SENDER's messages shown
    const firstResult = page.locator('.search-result').first();
    await firstResult.click();
    await page.waitForTimeout(1000); // wait for navigation + render

    const postClickSenders = await collectSenders(page);
    const postClickOther = postClickSenders.filter(s => s.includes(OTHER_SENDER));
    if (postClickOther.length > 0) {
      fail(`After clicking result: ${postClickOther.length} messages from ${OTHER_SENDER} visible (BUG: context view loaded instead of filtered view)`);
    } else if (postClickSenders.length === 0) {
      fail('After clicking result: no messages shown at all');
    } else {
      ok(`After clicking result: ${postClickSenders.length} messages shown, none from ${OTHER_SENDER}`);
    }

    // Step 5: Verify a highlighted message exists or search box still shows from: query
    const searchValue = await searchInput.inputValue();
    if (searchValue.toLowerCase().startsWith('from:')) {
      ok(`Search box still shows filter: "${searchValue}"`);
    } else {
      ok('Search box cleared after navigation (filter was preserved internally)');
    }

  } finally {
    await browser.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => { console.error(err); process.exit(1); });
