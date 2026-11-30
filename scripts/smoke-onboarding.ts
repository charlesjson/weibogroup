/**
 * Smoke test for the QR onboarding browser flow (does NOT complete a login —
 * it verifies the collector can launch Chromium, reach the passport signin page,
 * and capture the QR image into a session). Uses an isolated temp schema.
 *
 *   WEIBO_PROFILES_DIR=/tmp/wb-smoke npx tsx scripts/smoke-onboarding.ts
 */
import { rmSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { createTestDatabase } from '../src/db/testing.js';
import { runOnboardingLoop } from '../src/services/collector/onboarding.js';

async function main(): Promise<void> {
  process.env.WEIBO_PROFILES_DIR ||= '/tmp/wb-smoke-profiles';
  const config: ReturnType<typeof loadConfig> = loadConfig();
  config.headless = true;

  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  const session: Awaited<ReturnType<typeof db.onboarding.createSession>> = await db.onboarding.createSession({
    mode: 'qr',
    label: 'smoke',
  });
  console.log('created session', session.id);

  let stop: boolean = false;
  const loop: Promise<void> = runOnboardingLoop(
    db,
    config,
    () => {},
    () => stop,
  );

  const deadline: number = Date.now() + 60_000;
  let captured: boolean = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const s: Awaited<ReturnType<typeof db.onboarding.getSession>> = await db.onboarding.getSession(
      session.id,
    );
    console.log('status:', s?.status, 'qr:', s?.qrImage ? `${s.qrImage.length} bytes` : 'none');
    if (s?.qrImage && s.status === 'awaiting_scan') {
      captured = true;
      break;
    }
    if (s && ['failed', 'expired', 'canceled'].includes(s.status)) break;
  }

  stop = true;
  await loop;
  await db.close();
  rmSync(process.env.WEIBO_PROFILES_DIR, { recursive: true, force: true });

  console.log(captured ? '\n✅ QR captured — onboarding browser flow works' : '\n❌ QR not captured');
  process.exit(captured ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
