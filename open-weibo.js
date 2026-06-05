const { chromium } = require('playwright');

async function main() {
  const context = await chromium.launchPersistentContext('.weibo-profile', {
    headless: false,
    executablePath: '/usr/bin/chromium',
    viewport: null,
    args: ['--start-maximized'],
  });

  const page = context.pages()[0] || await context.newPage();
  await page.goto('https://weibo.com/', { waitUntil: 'domcontentloaded' });
  console.log('Weibo is open. Waiting for login...');

  process.on('SIGINT', async () => {
    await context.close();
    process.exit(0);
  });

  await new Promise(() => {});
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
