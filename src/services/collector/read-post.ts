import type { BrowserContext, Page, APIResponse, JSHandle } from 'playwright';
import type { PostReadsRepo } from '../../db/repo/post-reads.js';
import { isRecord } from '../../utils/helpers.js';
import { postBid, resolvePostTarget, statusBody, statusMid, type PostRead } from '../../weibo/post.js';
import type { AccountSessionGovernor } from './governor.js';

type PostSession = BrowserContext | Pick<import('../../weibo/go-session.js').GoSession, 'get' | 'asset'>;
type Pace = <T>(op: () => Promise<T>) => Promise<T>;

function remaining(deadline: number, cap = 8000): number {
  const ms: number = deadline - Date.now();
  if (ms <= 0) throw new Error('POST_READ_TIMEOUT');
  return Math.max(1, Math.min(ms, cap));
}
async function jsonFrom(context: PostSession, url: string, deadline: number): Promise<unknown> {
  if ('get' in context) return context.get(url, remaining(deadline));
  const response: Awaited<ReturnType<typeof context.request.get>> = await context.request.get(url, {
    maxRedirects: 0,
    timeout: remaining(deadline),
    headers: { accept: 'application/json', referer: 'https://weibo.com/' },
  });
  try {
    return response.ok() ? await response.json() : undefined;
  } finally {
    await response.dispose();
  }
}
async function expand(
  context: PostSession,
  raw: Record<string, unknown>,
  deadline: number,
  pace: Pace,
  depth = 0,
): Promise<void> {
  const mid: string | undefined = statusMid(raw);
  if (!mid || depth > 3) return;
  if (
    (raw.isLongText || raw.is_long_text || raw.truncated) &&
    !(isRecord(raw.longText) && raw.longText.longTextContent)
  ) {
    const result: unknown = await pace(() =>
      jsonFrom(context, 'https://weibo.com/ajax/statuses/longtext?id=' + mid, deadline),
    ).catch(() => undefined);
    if (
      isRecord(result) &&
      isRecord(result.data) &&
      typeof result.data.longTextContent === 'string' &&
      (!statusMid(result.data) || statusMid(result.data) === mid)
    )
      raw.longText = result.data;
  }
  if (isRecord(raw.retweeted_status)) await expand(context, raw.retweeted_status, deadline, pace, depth + 1);
}

// Read only the main post. Feed/timeline cards, recommendations, and the
// quoted post's own text cannot act as evidence for the outer post.
async function renderedStatus(page: Page, mid: string, deadline: number): Promise<unknown> {
  const url: string = 'https://m.weibo.cn/detail/' + mid;
  await page.routeWebSocket('**/*', (socket) => socket.close());
  await page.addInitScript(() => {
    window.open = () => null;
  });
  await page.route('**/*', async (route) => {
    const req: ReturnType<typeof route.request> = route.request(),
      dest: URL = new URL(req.url());
    const staticHost: boolean = dest.hostname === 'h5.sinaimg.cn' || dest.hostname === 'h5.sinaimg.com';
    const allow: boolean =
      dest.protocol === 'https:' &&
      !dest.port &&
      !dest.username &&
      !dest.password &&
      req.method() === 'GET' &&
      (req.isNavigationRequest()
        ? req.frame() === page.mainFrame() && dest.href === url
        : (dest.origin === 'https://m.weibo.cn' || staticHost) &&
          ['script', 'stylesheet', 'xhr', 'fetch'].includes(req.resourceType()));
    if (!allow) {
      await route.abort().catch(() => undefined);
      return;
    }
    // Page routes do not intercept a redirected request a second time.
    const response: APIResponse | undefined = await Promise.resolve()
      .then(() => route.fetch({ maxRedirects: 0, timeout: remaining(deadline) }))
      .catch(() => undefined);
    try {
      if (response && response.status() < 300) await route.fulfill({ response });
      else await route.abort();
    } catch {
      /* Page closed at the deadline. */
    } finally {
      await response?.dispose();
    }
  });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: remaining(deadline) });
  const handle: JSHandle<false | Record<string, unknown>> = await page.waitForFunction(
    (id) => {
      const win = window as Window & { $render_data?: Array<{ status?: Record<string, unknown> }> };
      const embedded: Record<string, unknown> | undefined = win.$render_data?.find(
        (item) => String(item.status?.idstr ?? item.status?.mid ?? item.status?.id) === id,
      )?.status;
      if (embedded) return embedded;
      const card: Element | null = document.querySelector(
        'article .weibo-main, .weibo-detail .weibo-main, .card.m-panel.card9 .weibo-main',
      );
      const body: Element | null | undefined = card?.querySelector('.weibo-og .weibo-text');
      if (!card || !body || document.querySelectorAll('.weibo-main').length !== 1) return false;
      const linked = card.querySelector<HTMLAnchorElement>('a.time, a.weibo-time');
      if (!linked || !['/status/' + id, '/detail/' + id].includes(new URL(linked.href).pathname))
        return false;
      // Without a structured repost/long-text marker we cannot assert completeness.
      return {
        idstr: id,
        text: body.innerHTML,
        user: { screen_name: card.querySelector('.weibo-nick')?.textContent },
        created_at: linked.getAttribute('title'),
        truncated: true,
      };
    },
    mid,
    { timeout: remaining(deadline) },
  );
  try {
    return await handle.jsonValue();
  } finally {
    await handle.dispose();
  }
}

export async function readLivePost(
  context: PostSession,
  input: string,
  deadline: number,
  pace: Pace,
): Promise<PostRead> {
  const target: Awaited<ReturnType<typeof resolvePostTarget>> = await resolvePostTarget(
    input,
    deadline,
    (url, init) =>
      pace(() =>
        'asset' in context
          ? context.asset(new URL(String(url)), 1, false, remaining(deadline))
          : fetch(url, init),
      ),
  );
  const mid: string = target.mid!;
  const direct: unknown = await pace(() =>
    jsonFrom(context, 'https://weibo.com/ajax/statuses/show?id=' + postBid(mid), deadline),
  ).catch(() => undefined);
  let found: ReturnType<typeof statusBody> = statusBody(direct, mid);
  if (found && isRecord(direct)) {
    await expand(context, direct, deadline, pace);
    found = statusBody(direct, mid);
    if (found?.complete)
      return { post: found, complete: true, source: 'api', readAt: new Date().toISOString() };
  }
  let page: Page | undefined;
  if (!('get' in context))
    try {
      remaining(deadline);
      page = await context.newPage();
      const activePage: Page = page;
      const raw: unknown = await pace(() => renderedStatus(activePage, mid, deadline));
      if (isRecord(raw) && statusMid(raw) === mid) {
        await expand(context, raw, deadline, pace);
        const rendered: ReturnType<typeof statusBody> = statusBody(raw, mid);
        if (rendered && (rendered.complete || !found || rendered.text.length >= found.text.length))
          return {
            post: rendered,
            complete: rendered.complete,
            source: 'page',
            readAt: new Date().toISOString(),
            ...(!rendered.complete ? { reason: 'POST_PARTIAL' } : {}),
          };
      }
    } catch {
      /* Retain verified structured evidence if rendering fails. */
    } finally {
      await page?.close().catch(() => undefined);
    }
  if (found)
    return {
      post: found,
      complete: false,
      source: 'api',
      readAt: new Date().toISOString(),
      reason: 'POST_PARTIAL',
    };
  throw new Error(Date.now() >= deadline ? 'POST_READ_TIMEOUT' : 'POST_UNAVAILABLE');
}

export async function runPostRead(
  repo: PostReadsRepo,
  context: PostSession,
  account: string,
  owner: string,
  governor: AccountSessionGovernor,
): Promise<'idle' | 'processed'> {
  const job: Awaited<ReturnType<typeof repo.claim>> = await repo.claim(account, owner);
  if (!job) return 'idle';
  let result: PostRead | null = null,
    error: string | null = null;
  const deadlineMs: number =
    typeof job.remainingSeconds === 'number'
      ? Date.now() + Math.max(0, job.remainingSeconds) * 1000 - 500
      : job.expiresAt * 1000 - 500;
  try {
    result = await readLivePost(context, job.url, deadlineMs, (op) => governor.execute('command', op));
  } catch (e: unknown) {
    const code: string = e instanceof Error ? e.message : '';
    error = ['POST_READ_TIMEOUT', 'UNSUPPORTED_POST_URL'].includes(code) ? code : 'POST_UNAVAILABLE';
  }
  await repo.finish(job.id, owner, result, error);
  return 'processed';
}
