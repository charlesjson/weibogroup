import { expect, test, type Locator, type Page } from 'playwright/test';
import { installMockApi } from './support/mock-api';

function random(seed: number): () => number {
  let state: number = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

async function interact(control: Locator, valueIndex: number): Promise<string> {
  const info: { tag: string; type: string; text: string; disabled: boolean } = await control.evaluate(
    (element) => ({
      tag: element.tagName.toLowerCase(),
      type: (element as HTMLInputElement).type || '',
      text: (element.textContent || '').trim().slice(0, 30),
      disabled: (element as HTMLButtonElement).disabled,
    }),
  );
  if (info.disabled) return `skip disabled ${info.tag} ${info.text}`;

  // Every verb gets a short timeout: controls behind an open modal <dialog>
  // are visible but inert, and an unbounded wait there would eat the whole
  // test budget. Failures surface as transient and the monkey moves on.
  if (info.tag === 'select') {
    const values: string[] = await control
      .locator('option:not(:disabled)')
      .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
    if (values.length) await control.selectOption(values[valueIndex % values.length], { timeout: 2_000 });
    return `select ${values[valueIndex % Math.max(1, values.length)] ?? ''}`;
  }
  if (info.tag === 'input' || info.tag === 'textarea') {
    if (info.type === 'checkbox' || info.type === 'radio') {
      await control.setChecked(!(await control.isChecked()), { timeout: 2_000 });
      return `toggle ${info.type}`;
    }
    if (info.type === 'date') await control.fill('2026-07-01', { timeout: 2_000 });
    else if (info.type !== 'number') await control.fill(`随机测试${valueIndex}`, { timeout: 2_000 });
    return `fill ${info.type || info.tag}`;
  }
  await control.click({ timeout: 2_000 });
  return `click ${info.text || info.tag}`;
}

async function monkey(page: Page, url: string, seed: number, steps: number): Promise<void> {
  const errors: string[] = [];
  const actions: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  page.on('requestfailed', (request) =>
    errors.push(`request: ${request.url()} ${request.failure()?.errorText}`),
  );
  page.on('dialog', (dialog) => dialog.accept());
  await installMockApi(page);
  await page.goto(url);
  await page.waitForLoadState('networkidle');

  const next: () => number = random(seed);
  for (let step: number = 0; step < steps; step += 1) {
    // A modal <dialog> or ARIA modal dialog makes the rest of the page inert;
    // only controls inside it are reachable — mirror that, like a real user would.
    const openDialog: Locator = page.locator('dialog[open], [role="dialog"][aria-modal="true"]:visible');
    const scope: Locator = (await openDialog.count()) > 0 ? openDialog.last() : page.locator('body');
    const controls: Locator = scope.locator(
      'button:visible, select:visible, input:visible, textarea:visible',
    );
    const count: number = await controls.count();
    expect(count, `no controls after actions:\n${actions.join('\n')}`).toBeGreaterThan(0);
    const index: number = Math.floor(next() * count);
    try {
      actions.push(`${step + 1}. ${await interact(controls.nth(index), Math.floor(next() * 100))}`);
    } catch (error: unknown) {
      // A click can legitimately replace its own component. Detached-element
      // races are retried on the next step; browser/Vue errors remain fatal.
      actions.push(
        `${step + 1}. transient: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
      );
    }
    await page.waitForTimeout(25);
    await expect(page.locator('#app'), `app disappeared after:\n${actions.join('\n')}`).not.toBeEmpty();
  }

  expect(errors, `browser errors after actions:\n${actions.join('\n')}\n\n${errors.join('\n')}`).toEqual([]);
}

test('exploratory random interactions keep the viewer healthy', async ({ page }) => {
  await monkey(page, '/', 0x51_ee_77, 50);
});

test('exploratory random interactions keep the admin healthy', async ({ page }) => {
  // 80 monkey steps against the now fully-loaded admin, each verb capped at 2s,
  // can run past the default 30s budget; triple it so the fuzz has room.
  test.slow();
  await monkey(page, '/admin.html', 0xad_11_00, 80);
});
