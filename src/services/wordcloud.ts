/**
 * Chinese text segmentation and word-frequency counting for the word‑cloud API.
 *
 * Uses `segmentit` with its built‑in default dictionary.  Segmenter
 * construction is expensive (~100ms), so we create it once and reuse it.
 */
import { Segment, useDefault } from 'segmentit';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import type { ChatDatabase } from '../db/index.js';
import { parseAccountGroupScope } from '../utils/account-group-scope.js';

// ── Segmenter singleton ────────────────────────────────────────────────────────

let _segmenter: Segment | undefined;

function segmenter(): Segment {
  if (!_segmenter) {
    _segmenter = new Segment();
    useDefault(_segmenter);
  }
  return _segmenter;
}

// ── Stopwords ──────────────────────────────────────────────────────────────────

const STOP_WORDS = new Set([
  '的', '了', '是', '我', '你', '他', '她', '它', '们', '这', '那', '吗', '吧',
  '啊', '呢', '哦', '嗯', '哈', '呀', '么', '啦', '不', '就', '也', '都', '还',
  '要', '会', '能', '可', '有', '没', '在', '和', '与', '或', '但', '而', '且',
  '如果', '因为', '所以', '然后', '虽然', '可以', '这个', '那个', '什么', '怎么',
  '一个', '一下', '一点', '一些', '一种', '一样', '自己', '知道', '觉得', '没有',
  '不是', '出来', '起来', '过来', '过去', '回来', '进去', '出去', '看到', '看到',
  '现在', '今天', '明天', '昨天', '已经', '还是', '比较', '真的', '应该', '可能',
  '大家', '一直', '一下', '不过', '的话', '吧', '嘛', '噢', '哇', '咯', '喔',
  '哈哈', '嘿嘿', '呵呵', '嘻嘻', '嗯嗯',
  // common chat filler
  '撤回', '消息', '图片', '表情', '动画', '分享',
  // punctuation / numeric
  'nbsp', 'amp', 'quot', 'www', 'http', 'https', 'com', 'cn', 'jpg', 'png', 'gif',
]);

const MIN_WORD_LEN = 2;

// Upper bound on messages segmented per word-cloud request. Segmentation is CPU-heavy, so we
// cap the sample rather than process an entire group's history for a single API call.
const WORDCLOUD_SAMPLE_LIMIT = 20_000;

// ── Public API ─────────────────────────────────────────────────────────────────

export interface WordEntry {
  text: string;
  count: number;
}

export interface WordCloudQuery {
  ownerUserId?: string;
  accountId?: string;
  groupId?: string;
  /** Epoch seconds for range start (inclusive). */
  fromTs?: number;
  /** Epoch seconds for range end (inclusive). */
  toTs?: number;
  /** Restrict the sample to a single sender. */
  senderUid?: string;
  /** Max words to return (default 100). */
  limit?: number;
}

export interface WordCloudResult {
  words: WordEntry[];
  sampleSize: number;
  sampleLimit: number;
  truncated: boolean;
}

/**
 * Query messages from the database, segment content, count word frequencies,
 * and return the top-N words sorted by frequency descending.
 */
export async function buildWordCloudResult(
  db: ChatDatabase,
  opts: WordCloudQuery,
): Promise<WordCloudResult> {
  const scope = parseAccountGroupScope(opts.accountId, opts.groupId);
  if (!scope.ok) throw new Error(scope.error);

  // Frequency counting is order-independent, so sample the most recent messages within the
  // range. This bounds memory/segmentation work regardless of how busy the group is.
  const sample = await db.messages.wordCloudContentSample({
    ownerUserId: opts.ownerUserId,
    accountId: opts.accountId,
    groupId: opts.groupId,
    from: opts.fromTs,
    to: opts.toTs,
    senderUid: opts.senderUid,
    limit: WORDCLOUD_SAMPLE_LIMIT,
    order: 'desc',
  });
  const seg = segmenter();
  const freq = new Map<string, number>();

  for (const [index, row] of sample.contents.entries()) {
    // Segmentation is synchronous CPU work. Let concurrent archive requests
    // finish between small batches instead of blocking the Viewer event loop.
    if (index > 0 && index % 32 === 0) await yieldToRequests();
    const content = String(row.content ?? '');
    if (!content.trim()) continue;

    const words = seg.doSegment(content);
    for (const word of words) {
      const clean = (typeof word === 'string' ? word : word.w).trim();
      if (clean.length < MIN_WORD_LEN) continue;
      if (STOP_WORDS.has(clean)) continue;
      freq.set(clean, (freq.get(clean) ?? 0) + row.count);
    }
  }

  const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
  const words = [...freq.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
  return { words, sampleSize: sample.sampleSize, sampleLimit: WORDCLOUD_SAMPLE_LIMIT, truncated: sample.truncated };
}
