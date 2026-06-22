import { chromium } from 'playwright';

async function main() {
  const profileDir = 'profiles/chnut';
  console.log(`启动浏览器 (profile: ${profileDir})...`);

  const ctx = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    args: ['--start-maximized'],
  });

  const page = ctx.pages()[0] || await ctx.newPage();

  // Step 1: 登录 weibo.com
  const subCookiesBefore = (await ctx.cookies()).filter(c => c.name === 'SUB');
  console.log('Step 1: 打开 weibo.com 登录...');
  await page.goto('https://weibo.com', { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {
    page.goto('https://weibo.com/login.php', { timeout: 30000 }).catch(() => {});
  });

  console.log('\n========================================');
  console.log('请在浏览器窗口中登录微博');
  console.log('kill', process.pid, '来关闭浏览器');
  console.log('========================================\n');
  console.log('PID=', process.pid);

  // 检测 weibo.com 登录
  let subDetected = false;
  let chatReady = false;
  for (let i = 0; i < 600 && !chatReady; i++) {
    await new Promise(r => setTimeout(r, 4000));

    // Check if SUB cookie appeared/changed (weibo.com login)
    if (!subDetected) {
      const cookies = await ctx.cookies();
      const sub = cookies.find(c => c.name === 'SUB');
      if (sub) {
        const before = subCookiesBefore.find(c => c.name === 'SUB');
        if (!before || before.value !== sub.value) {
          console.log('✅ 检测到微博登录 (SUB cookie)');
          console.log('   domain:', sub.domain, 'expires:', new Date(sub.expires! * 1000).toISOString());
          subDetected = true;

          // 登录成功，立即导航到 chat 页面
          console.log('\nStep 2: 打开聊天页面获取 chat 认证...');
          await page.goto('https://api.weibo.com/chat#/chat', { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {
            page.goto('https://api.weibo.com/chat#/chat', { timeout: 15000 }).catch(() => {});
          });
          await page.waitForTimeout(5000);

          const bodyText = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
          console.log('Chat page body:', bodyText?.substring(0, 150));
          const looksLoggedIn = /聊天|消息|联系人|群/.test(bodyText || '');
          console.log('Chat UI 加载状态:', looksLoggedIn ? '已加载' : '未加载');
        }
      }
    } else if (!chatReady) {
      // Check chat page status periodically
      try {
        const bodyText = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
        const looksLoggedIn = /聊天|消息|联系人|群/.test(bodyText || '');
        if (looksLoggedIn) {
          // Try calling the API to verify
          const apiResult = await page.evaluate(() => {
            return fetch('https://api.weibo.com/webim/query_primary_info.json?source=67800603072&t=0.1')
              .then(r => r.json())
              .then(d => d?.data?.profile?.id ? 'ok:' + d.data.profile.id : 'fail:' + JSON.stringify(d).substring(0, 100))
              .catch(e => 'err:' + String(e));
          }).catch(() => 'eval-err');
          console.log('API test:', apiResult);

          if (apiResult?.startsWith('ok:')) {
            console.log('\n✅ Chat API 认证成功！Session 已就绪');
            chatReady = true;
            await new Promise(r => setTimeout(r, 5000));
            await ctx.close();
            console.log('浏览器已关闭');
            process.exit(0);
          }
        }
      } catch {}
    }

    if (i % 15 === 0 && i > 0) console.log(`  等待 ${i * 4}s ...`);
  }

  await ctx.close();
  console.log('超时，浏览器已关闭');
}

main().catch(console.error);
