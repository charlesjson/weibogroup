import { jsPDF } from 'jspdf';

export interface AnswerExportLabels {
  kind: string;
  question: string;
  range: string;
  status: string;
  model: string;
  createdAt: string;
  finishedAt: string;
  answer: string;
  noQuestion: string;
  unknown: string;
}

export interface AnswerExportDocument {
  title: string;
  kind: string;
  question: string | null;
  range: string;
  status: string;
  model: string | null;
  createdAt: string;
  finishedAt: string;
  answer: string;
}

const DEFAULT_LABELS: AnswerExportLabels = {
  kind: 'Type',
  question: 'Question',
  range: 'Date range',
  status: 'Status',
  model: 'Model',
  createdAt: 'Created',
  finishedAt: 'Finished',
  answer: 'Answer',
  noQuestion: 'Scheduled/daily summary',
  unknown: '-',
};

function oneLine(value: string | null | undefined, fallback: string): string {
  const normalized: string = (value ?? '').replace(/[\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return normalized || fallback;
}

function markdownValue(value: string | null | undefined, fallback: string): string {
  return oneLine(value, fallback).replaceAll('|', '\\|');
}

interface ResolvedAnswerDocument {
  title: string;
  kind: string;
  question: string;
  range: string;
  status: string;
  model: string;
  createdAt: string;
  finishedAt: string;
  answer: string;
  labels: AnswerExportLabels;
}

function resolveAnswerDocument(
  document: AnswerExportDocument,
  labels: Partial<AnswerExportLabels>,
): ResolvedAnswerDocument {
  const mergedLabels: AnswerExportLabels = { ...DEFAULT_LABELS, ...labels };
  return {
    title: oneLine(document.title, mergedLabels.answer),
    kind: oneLine(document.kind, mergedLabels.unknown),
    question: oneLine(document.question, mergedLabels.noQuestion),
    range: oneLine(document.range, mergedLabels.unknown),
    status: oneLine(document.status, mergedLabels.unknown),
    model: oneLine(document.model, mergedLabels.unknown),
    createdAt: oneLine(document.createdAt, mergedLabels.unknown),
    finishedAt: oneLine(document.finishedAt, mergedLabels.unknown),
    answer: document.answer.trim() || mergedLabels.unknown,
    labels: mergedLabels,
  };
}

export function buildAnswerMarkdown(
  document: AnswerExportDocument,
  labels: Partial<AnswerExportLabels> = {},
): string {
  const resolved: ResolvedAnswerDocument = resolveAnswerDocument(document, labels);
  const { labels: mergedLabels } = resolved;
  return [
    `# ${resolved.title}`,
    '',
    `| ${mergedLabels.kind} | ${markdownValue(resolved.kind, mergedLabels.unknown)} |`,
    `| --- | --- |`,
    `| ${mergedLabels.question} | ${markdownValue(resolved.question, mergedLabels.unknown)} |`,
    `| ${mergedLabels.range} | ${markdownValue(resolved.range, mergedLabels.unknown)} |`,
    `| ${mergedLabels.status} | ${markdownValue(resolved.status, mergedLabels.unknown)} |`,
    `| ${mergedLabels.model} | ${markdownValue(resolved.model, mergedLabels.unknown)} |`,
    `| ${mergedLabels.createdAt} | ${markdownValue(resolved.createdAt, mergedLabels.unknown)} |`,
    `| ${mergedLabels.finishedAt} | ${markdownValue(resolved.finishedAt, mergedLabels.unknown)} |`,
    '',
    `## ${mergedLabels.answer}`,
    '',
    resolved.answer,
    '',
  ].join('\n');
}

export function buildAnswerText(
  document: AnswerExportDocument,
  labels: Partial<AnswerExportLabels> = {},
): string {
  const resolved: ResolvedAnswerDocument = resolveAnswerDocument(document, labels);
  const { labels: resolvedLabels } = resolved;
  return [
    resolved.title,
    '',
    `${resolvedLabels.kind}: ${resolved.kind}`,
    `${resolvedLabels.question}: ${resolved.question}`,
    `${resolvedLabels.range}: ${resolved.range}`,
    `${resolvedLabels.status}: ${resolved.status}`,
    `${resolvedLabels.model}: ${resolved.model}`,
    `${resolvedLabels.createdAt}: ${resolved.createdAt}`,
    `${resolvedLabels.finishedAt}: ${resolved.finishedAt}`,
    '',
    `${resolvedLabels.answer}:`,
    '',
    resolved.answer,
    '',
  ].join('\n');
}

const FONT_REGULAR = 'NotoSansSC';
const FONT_BOLD = 'NotoSansSC-Bold';
const REGULAR_URL = '/fonts/NotoSansSC-Regular.ttf';
const BOLD_URL = '/fonts/NotoSansSC-Bold.ttf';

let fontLoadPromise: Promise<void> | null = null;

async function arrayBufferToBase64(buffer: ArrayBuffer): Promise<string> {
  const bytes: Uint8Array = new Uint8Array(buffer);
  const chunkSize: number = 0x8000;
  const parts: string[] = [];
  for (let i: number = 0; i < bytes.length; i += chunkSize) {
    const chunk: string = String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    parts.push(chunk);
  }
  return btoa(parts.join(''));
}

async function fetchFont(url: string): Promise<string> {
  const response: Response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to load font: ${url}`);
  return arrayBufferToBase64(await response.arrayBuffer());
}

async function ensureFonts(): Promise<void> {
  if (fontLoadPromise) return fontLoadPromise;
  fontLoadPromise = (async (): Promise<void> => {
    const [regular, bold]: readonly string[] = await Promise.all([fetchFont(REGULAR_URL), fetchFont(BOLD_URL)]);
    const vfs = { [`${FONT_REGULAR}.ttf`]: regular, [`${FONT_BOLD}.ttf`]: bold };
    jsPDF.API.events?.push?.(['addFonts', (): void => {
      // no-op; fonts registered via addFileToVFS/addFont on each doc instance
    }]);
    // Store on the default prototype so every new jsPDF instance can access them.
    (jsPDF as unknown as { _vfs?: Record<string, string> })._vfs = vfs;
  })();
  return fontLoadPromise;
}

type BlockStyle = 'title' | 'subtitle' | 'disclaimer' | 'section' | 'topic' | 'subheader' | 'bullet' | 'subbullet' | 'body' | 'spacer';

interface ContentBlock {
  text: string;
  style: BlockStyle;
}

function classifyLine(line: string, index: number, allLines: readonly string[]): BlockStyle {
  const trimmed: string = line.trim();
  if (trimmed === '') return 'spacer';
  if (index < 3) {
    if (trimmed.includes('本日报由') || trimmed.includes('AI 总结')) return 'disclaimer';
    if (allLines[index - 1]?.trim() === '' && allLines[index + 1]?.trim() === '') return 'subtitle';
    return 'title';
  }
  if (/^核心讨论话题$|^其他分享与讨论$|^补充说明$/u.test(trimmed)) return 'section';
  if (/^话题\d+[：:]/u.test(trimmed)) return 'topic';
  if (/^[·・]/u.test(trimmed)) return 'bullet';
  if (/^[-—]\s/u.test(trimmed)) return 'subbullet';
  if (trimmed.length <= 30 && trimmed.endsWith(':')) return 'subheader';
  if (trimmed.length <= 20 && !/[，。！？\u3001-\u303f]/u.test(trimmed) && allLines[index + 1]?.trim().startsWith('·')) return 'subheader';
  return 'body';
}

function parseContent(answer: string): ContentBlock[] {
  const lines: string[] = answer.replace(/\r\n?/gu, '\n').split('\n');
  const blocks: ContentBlock[] = [];
  for (let i: number = 0; i < lines.length; i += 1) {
    const style: BlockStyle = classifyLine(lines[i] ?? '', i, lines);
    if (style === 'spacer') continue;
    blocks.push({ text: lines[i] ?? '', style });
  }
  return blocks;
}

const STYLE_CONFIG: Record<BlockStyle, { font: string; size: number; color: [number, number, number]; indent: number; spaceBefore: number; spaceAfter: number; lineHeight: number }> = {
  title:       { font: FONT_BOLD,   size: 17, color: [30, 30, 30],  indent: 0, spaceBefore: 0,  spaceAfter: 4,  lineHeight: 24 },
  subtitle:    { font: FONT_REGULAR, size: 11, color: [120, 120, 120], indent: 0, spaceBefore: 0,  spaceAfter: 2,  lineHeight: 16 },
  disclaimer:  { font: FONT_REGULAR, size: 9,  color: [150, 150, 150], indent: 0, spaceBefore: 0,  spaceAfter: 12, lineHeight: 14 },
  section:     { font: FONT_BOLD,   size: 13, color: [40, 40, 40],  indent: 0, spaceBefore: 14, spaceAfter: 6,  lineHeight: 20 },
  topic:       { font: FONT_BOLD,   size: 11, color: [50, 50, 50],  indent: 0, spaceBefore: 10, spaceAfter: 3,  lineHeight: 17 },
  subheader:   { font: FONT_BOLD,   size: 10, color: [60, 60, 60],  indent: 0, spaceBefore: 6,  spaceAfter: 2,  lineHeight: 15 },
  bullet:      { font: FONT_REGULAR, size: 10, color: [50, 50, 50],  indent: 6, spaceBefore: 1,  spaceAfter: 1,  lineHeight: 15 },
  subbullet:   { font: FONT_REGULAR, size: 10, color: [80, 80, 80],  indent: 12, spaceBefore: 0, spaceAfter: 0, lineHeight: 15 },
  body:        { font: FONT_REGULAR, size: 10, color: [50, 50, 50],  indent: 0, spaceBefore: 1,  spaceAfter: 1,  lineHeight: 15 },
  spacer:      { font: FONT_REGULAR, size: 10, color: [0, 0, 0],    indent: 0, spaceBefore: 0,  spaceAfter: 0,  lineHeight: 10 },
};

/**
 * Creates a styled PDF using jsPDF with dynamically loaded Noto Sans SC fonts.
 * Fonts are fetched lazily on first export and cached by the browser.
 */
export async function createAnswerPdfBlob(
  document: AnswerExportDocument,
  labels: Partial<AnswerExportLabels> = {},
): Promise<Blob> {
  await ensureFonts();
  const resolved: ResolvedAnswerDocument = resolveAnswerDocument(document, labels);
  const blocks: ContentBlock[] = parseContent(resolved.answer);

  const doc: jsPDF = new jsPDF({ unit: 'pt', format: 'a4' });
  const vfs = (jsPDF as unknown as { _vfs?: Record<string, string> })._vfs;
  if (vfs) {
    doc.addFileToVFS(`${FONT_REGULAR}.ttf`, vfs[`${FONT_REGULAR}.ttf`] ?? '');
    doc.addFileToVFS(`${FONT_BOLD}.ttf`, vfs[`${FONT_BOLD}.ttf`] ?? '');
    doc.addFont(`${FONT_REGULAR}.ttf`, FONT_REGULAR, 'normal');
    doc.addFont(`${FONT_BOLD}.ttf`, FONT_BOLD, 'normal');
  }

  const pageWidth: number = doc.internal.pageSize.getWidth();
  const pageHeight: number = doc.internal.pageSize.getHeight();
  const margin: number = 50;
  const contentWidth: number = pageWidth - margin * 2;
  let cursorY: number = margin;

  function addPageNumber(): void {
    const pageNum: number = doc.getCurrentPageInfo().pageNumber;
    doc.setFont(FONT_REGULAR, 'normal');
    doc.setFontSize(9);
    doc.setTextColor(160, 160, 160);
    const text: string = String(pageNum);
    const textWidth: number = doc.getTextWidth(text);
    doc.text(text, (pageWidth - textWidth) / 2, pageHeight - 20);
  }

  function ensureSpace(height: number): void {
    if (cursorY + height > pageHeight - margin - 20) {
      addPageNumber();
      doc.addPage();
      cursorY = margin;
    }
  }

  function drawBlock(block: ContentBlock): void {
    const config = STYLE_CONFIG[block.style];
    const indent: number = config.indent;
    const maxWidth: number = contentWidth - indent;
    const wrapped: string[] = doc.splitTextToSize(block.text, maxWidth) as string[];
    const totalHeight: number = wrapped.length * config.lineHeight + config.spaceBefore + config.spaceAfter;

    ensureSpace(totalHeight);
    cursorY += config.spaceBefore;

    doc.setFont(config.font, 'normal');
    doc.setFontSize(config.size);
    doc.setTextColor(...config.color);

    for (const line of wrapped) {
      doc.text(line, margin + indent, cursorY);
      cursorY += config.lineHeight;
      ensureSpace(config.lineHeight);
    }
    cursorY += config.spaceAfter - config.lineHeight;
  }

  for (const block of blocks) {
    drawBlock(block);
  }

  addPageNumber();
  return doc.output('blob');
}
