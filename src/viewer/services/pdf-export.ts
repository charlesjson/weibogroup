import { join } from 'node:path';
import type PDFKit from 'pdfkit';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';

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
  if (/^[·・]/u.test(trimmed)) return 'bullet';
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

export function createAiSummaryPdfStream(job: AiAnalysisJob, fontsDir: string): PdfExportResult {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const PDFDocument = require('pdfkit') as typeof import('pdfkit');
  const doc: InstanceType<typeof PDFDocument> = new PDFDocument({
    size: [PAGE_WIDTH, PAGE_HEIGHT],
    margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
    bufferPages: true,
  });

  doc.registerFont(FONT_REGULAR, join(fontsDir, 'NotoSansSC-Regular.ttf'));
  doc.registerFont(FONT_BOLD, join(fontsDir, 'NotoSansSC-Bold.ttf'));

  const contentWidth: number = PAGE_WIDTH - MARGIN * 2;
  let cursorY: number = MARGIN;
  let pageNumber: number = 1;

  function addPageNumber(): void {
    doc.font(FONT_REGULAR).fontSize(9).fillColor('#a0a0a0');
    const text: string = String(pageNumber);
    const textWidth: number = doc.widthOfString(text);
    doc.text(text, (PAGE_WIDTH - textWidth) / 2, FOOTER_Y, { lineBreak: false });
  }

  function ensureSpace(height: number): void {
    if (cursorY + height > BOTTOM_LIMIT) {
      addPageNumber();
      doc.addPage();
      pageNumber += 1;
      cursorY = MARGIN;
    }
  }

  const blocks: ContentBlock[] = parseContent(job.content ?? '');

  for (const block of blocks) {
    const config: StyleConfig = STYLE_CONFIG[block.style];
    cursorY += config.spaceBefore;

    doc.font(config.font).fontSize(config.size).fillColor(config.color);
    const maxWidth: number = contentWidth - config.indent;
    const height: number = doc.heightOfString(block.text, { width: maxWidth });
    ensureSpace(height + config.spaceAfter);

    doc.text(block.text, MARGIN + config.indent, cursorY, { width: maxWidth, lineBreak: true });
    cursorY = doc.y + config.spaceAfter;
  }

  addPageNumber();
  doc.end();

  const datePart: string = job.fromDate === job.toDate ? job.fromDate : `${job.fromDate}-${job.toDate}`;
  const filename: string = `ai-summary-${datePart}-${job.id}.pdf`;

  return { stream: doc, filename };
}
