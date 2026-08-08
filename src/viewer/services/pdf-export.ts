import { join } from 'node:path';
import type PDFKit from 'pdfkit';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import { buildPublicMessageUrl, messageReferenceSegments } from '../../utils/message-links.js';

interface StyleConfig {
  font: 'NotoSansSC' | 'NotoSansSC-Bold';
  size: number;
  color: string;
  indent: number;
  spaceBefore: number;
  spaceAfter: number;
}

type BlockStyle = 'title' | 'subtitle' | 'disclaimer' | 'section' | 'topic' | 'subheader' | 'bullet' | 'subbullet' | 'body';

interface ContentBlock {
  text: string;
  style: BlockStyle;
}

const FONT_REGULAR = 'NotoSansSC' as const;
const FONT_BOLD = 'NotoSansSC-Bold' as const;
/** Standard hyperlink blue (Word-style); visible affordance for citation links. */
const LINK_COLOR = '#0563c1' as const;
const PAGE_WIDTH: number = 595.28;
const PAGE_HEIGHT: number = 841.89;
const MARGIN: number = 50;
const FOOTER_Y: number = PAGE_HEIGHT - 24;
const BOTTOM_LIMIT: number = PAGE_HEIGHT - MARGIN - 20;

const STYLE_CONFIG: Record<BlockStyle, StyleConfig> = {
  title:      { font: FONT_BOLD,    size: 17, color: '#1e1e1e', indent: 0, spaceBefore: 0,  spaceAfter: 6 },
  subtitle:   { font: FONT_REGULAR, size: 11, color: '#787878', indent: 0, spaceBefore: 0,  spaceAfter: 2 },
  disclaimer: { font: FONT_REGULAR, size: 9,  color: '#969696', indent: 0, spaceBefore: 0,  spaceAfter: 14 },
  section:    { font: FONT_BOLD,    size: 13, color: '#282828', indent: 0, spaceBefore: 16, spaceAfter: 8 },
  topic:      { font: FONT_BOLD,    size: 11, color: '#323232', indent: 0, spaceBefore: 12, spaceAfter: 4 },
  subheader:  { font: FONT_BOLD,    size: 10, color: '#3c3c3c', indent: 0, spaceBefore: 8,  spaceAfter: 3 },
  bullet:     { font: FONT_REGULAR, size: 10, color: '#323232', indent: 6,  spaceBefore: 2,  spaceAfter: 2 },
  subbullet:  { font: FONT_REGULAR, size: 10, color: '#505050', indent: 12, spaceBefore: 0,  spaceAfter: 0 },
  body:       { font: FONT_REGULAR, size: 10, color: '#323232', indent: 0, spaceBefore: 2,  spaceAfter: 2 },
};

function classifyLine(line: string, index: number, allLines: readonly string[]): BlockStyle {
  const trimmed: string = line.trim();
  if (trimmed === '') return 'body';
  if (index < 3) {
    if (trimmed.includes('本日报由') || trimmed.includes('AI 总结')) return 'disclaimer';
    if (allLines[index - 1]?.trim() === '' && allLines[index + 1]?.trim() === '') return 'subtitle';
    return 'title';
  }
  if (/^核心讨论话题$|^其他分享与讨论$|^补充说明$/u.test(trimmed)) return 'section';
  if (/^话题\d+[：:]/u.test(trimmed)) return 'topic';
  if (/^[·・◦○●]/u.test(trimmed)) return 'bullet';
  if (/^[--]\s/u.test(trimmed)) return 'subbullet';
  if (trimmed.length <= 30 && trimmed.endsWith(':')) return 'subheader';
  if (trimmed.length <= 20 && !/[，。！？\u3001-\u303f]/u.test(trimmed) && allLines[index + 1]?.trim().startsWith('·')) return 'subheader';
  return 'body';
}

function parseContent(answer: string): ContentBlock[] {
  const lines: string[] = answer.replace(/\r\n?/gu, '\n').split('\n');
  const blocks: ContentBlock[] = [];
  for (let i: number = 0; i < lines.length; i += 1) {
    const line: string = lines[i] ?? '';
    if (line.trim() === '') continue;
    blocks.push({ text: line, style: classifyLine(line, i, lines) });
  }
  return blocks;
}

export interface PdfExportResult {
  stream: NodeJS.ReadableStream;
  filename: string;
}

interface TextSegment {
  text: string;
  bold: boolean;
  link?: string;
}

function parseInlineMarkdown(text: string, buildHref?: (messageId: string) => string): TextSegment[] {
  const segments: TextSegment[] = [];
  const boldPattern: RegExp = /\*\*(.+?)\*\*/gu;
  const appendBoldParts = (part: string): void => {
    let lastIndex: number = 0;
    let match: RegExpExecArray | null;
    boldPattern.lastIndex = 0;
    while ((match = boldPattern.exec(part)) !== null) {
      if (match.index > lastIndex) {
        segments.push({ text: part.slice(lastIndex, match.index), bold: false });
      }
      segments.push({ text: match[1] ?? '', bold: true });
      lastIndex = boldPattern.lastIndex;
    }
    if (lastIndex < part.length) {
      segments.push({ text: part.slice(lastIndex), bold: false });
    }
  };
  for (const segment of messageReferenceSegments(text)) {
    if (segment.messageId && buildHref) {
      segments.push({ text: segment.text, bold: false, link: buildHref(segment.messageId) });
      continue;
    }
    appendBoldParts(segment.text);
  }
  return segments.length > 0 ? segments : [{ text, bold: false }];
}

function stripMarkdown(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/gu, '$1').replace(/`(.+?)`/gu, '$1');
}

function styleForBlock(style: BlockStyle, config: StyleConfig): { font: 'NotoSansSC' | 'NotoSansSC-Bold'; boldOverride: boolean } {
  if (config.font === FONT_BOLD) return { font: FONT_BOLD, boldOverride: true };
  return { font: FONT_REGULAR, boldOverride: false };
}

export function createAiSummaryPdfStream(
  job: AiAnalysisJob,
  fontsDir: string,
  options: { publicBaseUrl?: string } = {},
): PdfExportResult {
  const buildHref: ((messageId: string) => string) | undefined = options.publicBaseUrl
    ? (messageId: string): string => buildPublicMessageUrl(options.publicBaseUrl!, {
      accountId: job.accountId,
      groupId: job.groupId,
      messageId,
    })
    : undefined;
  const datePart: string = job.fromDate === job.toDate ? job.fromDate : `${job.fromDate}-${job.toDate}`;
  const reportTitle: string = (job.content ?? '')
    .split('\n')
    .map((line: string): string => line.trim())
    .find((line: string): boolean => line !== '')
    ?.replace(/\*\*/gu, '')
    ?? `AI ${job.kind === 'summary' ? '日报' : '问答'} ${datePart}`;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const PDFDocument = require('pdfkit') as typeof import('pdfkit');
  const doc: InstanceType<typeof PDFDocument> = new PDFDocument({
    size: [PAGE_WIDTH, PAGE_HEIGHT],
    margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
    bufferPages: true,
    info: {
      Title: reportTitle.slice(0, 200),
      Subject: `${job.kind === 'summary' ? '群聊日报' : 'AI 问答'} ${datePart}`,
      Creator: 'weibogroup',
      Keywords: 'weibo, ai, summary, daily report',
    },
  });

  doc.registerFont(FONT_REGULAR, join(fontsDir, 'NotoSansSC-Regular.ttf'));
  doc.registerFont(FONT_BOLD, join(fontsDir, 'NotoSansSC-Bold.ttf'));

  const contentWidth: number = PAGE_WIDTH - MARGIN * 2;
  let cursorY: number = MARGIN;

  function drawPageNumber(pageIndex: number, pageTotal: number): void {
    doc.font(FONT_REGULAR).fontSize(9).fillColor('#a0a0a0');
    const text: string = `${pageIndex} / ${pageTotal}`;
    const textWidth: number = doc.widthOfString(text);
    doc.text(text, (PAGE_WIDTH - textWidth) / 2, FOOTER_Y, { lineBreak: false });
  }

  function ensureSpace(height: number): void {
    if (cursorY + height > BOTTOM_LIMIT) {
      doc.addPage();
      cursorY = MARGIN;
    }
  }

  const blocks: ContentBlock[] = parseContent(job.content ?? '');

  for (const block of blocks) {
    const config: StyleConfig = STYLE_CONFIG[block.style];
    cursorY += config.spaceBefore;

    const plainText: string = stripMarkdown(block.text);
    const segments: TextSegment[] = parseInlineMarkdown(block.text, buildHref);
    const maxWidth: number = contentWidth - config.indent;
    const height: number = doc.heightOfString(plainText, { width: maxWidth });
    ensureSpace(height + config.spaceAfter);

    const { font: baseFont, boldOverride } = styleForBlock(block.style, config);
    const baseColor: string = config.color;
    const indentX: number = MARGIN + config.indent;

    for (let si: number = 0; si < segments.length; si += 1) {
      const seg: TextSegment = segments[si]!;
      const isLast: boolean = si === segments.length - 1;
      const segFont: 'NotoSansSC' | 'NotoSansSC-Bold' = boldOverride || seg.bold ? FONT_BOLD : baseFont;
      // Continued text() calls inherit the previous segment's options, so
      // non-link segments must explicitly reset the flags they would
      // otherwise leak from an earlier link segment on the same line.
      const linkOption: Record<string, unknown> = seg.link
        ? { link: seg.link, underline: true }
        : { link: null, underline: false };
      doc.font(segFont).fontSize(config.size).fillColor(seg.link ? LINK_COLOR : baseColor);
      if (si === 0) {
        doc.text(seg.text, indentX, cursorY, {
          width: maxWidth, lineBreak: true, continued: !isLast, ...linkOption,
        });
      } else {
        doc.text(seg.text, { width: maxWidth, continued: !isLast, ...linkOption });
      }
    }
    if (segments.length === 0) {
      doc.font(baseFont).fontSize(config.size).fillColor(baseColor);
      doc.text('', indentX, cursorY, { width: maxWidth });
    }
    cursorY = doc.y + config.spaceAfter;
  }

  // Page numbers must be drawn before end(): PDFKit's end() flushes and
  // finalizes every buffered page stream, making post-end drawing a no-op.
  const range: { count: number } = doc.bufferedPageRange();
  for (let pageIndex: number = 0; pageIndex < range.count; pageIndex += 1) {
    doc.switchToPage(pageIndex);
    drawPageNumber(pageIndex + 1, range.count);
  }
  doc.end();

  const filename: string = `ai-summary-${datePart}-${job.id}.pdf`;

  return { stream: doc, filename };
}
