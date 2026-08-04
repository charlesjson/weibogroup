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
  unknown: '—',
};

const PDF_PAGE_WIDTH: number = 595;
const PDF_PAGE_HEIGHT: number = 842;
const PDF_PAGE_MARGIN: number = 50;
const PDF_CONTENT_WIDTH: number = PDF_PAGE_WIDTH - PDF_PAGE_MARGIN * 2;
const PDF_FONT_SIZE: number = 10;
const PDF_LATIN_CHARACTER_WIDTH: number = PDF_FONT_SIZE * 0.55;
const PDF_WIDE_CHARACTER_WIDTH: number = PDF_FONT_SIZE;
const PDF_LINE_HEIGHT: number = 15;
const PDF_LINES_PER_PAGE: number = 49;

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

function utf16Hex(value: string): string {
  let result: string = 'FEFF';
  for (const character of value) {
    const codePoint: number = character.codePointAt(0) ?? 0x20;
    if (codePoint <= 0xFFFF) {
      result += codePoint.toString(16).padStart(4, '0');
      continue;
    }
    const adjusted: number = codePoint - 0x10000;
    const high: number = 0xD800 + (adjusted >> 10);
    const low: number = 0xDC00 + (adjusted & 0x3FF);
    result += high.toString(16).padStart(4, '0');
    result += low.toString(16).padStart(4, '0');
  }
  return result.toUpperCase();
}

function pdfCharacterWidth(character: string): number {
  if (character === '\t') return PDF_LATIN_CHARACTER_WIDTH * 4;
  const codePoint: number = character.codePointAt(0) ?? 0x20;
  return codePoint <= 0x7F ? PDF_LATIN_CHARACTER_WIDTH : PDF_WIDE_CHARACTER_WIDTH;
}

function wrapLine(line: string): string[] {
  const characters: string[] = Array.from(line);
  if (characters.length === 0) return [''];
  const result: string[] = [];
  let current: string = '';
  let currentWidth: number = 0;
  for (const character of characters) {
    const characterWidth: number = pdfCharacterWidth(character);
    if (current && currentWidth + characterWidth > PDF_CONTENT_WIDTH) {
      result.push(current);
      current = '';
      currentWidth = 0;
    }
    current += character;
    currentWidth += characterWidth;
  }
  if (current) result.push(current);
  return result;
}

function wrappedLines(text: string): string[] {
  const result: string[] = [];
  for (const line of text.replace(/\r\n?/gu, '\n').split('\n')) {
    result.push(...wrapLine(line));
  }
  return result.length > 0 ? result : [''];
}

function pageContent(lines: readonly string[]): string {
  const content: string[] = [
    'BT',
    `/F1 ${PDF_FONT_SIZE} Tf`,
    `${PDF_PAGE_MARGIN} ${PDF_PAGE_HEIGHT - PDF_PAGE_MARGIN} Td`,
  ];
  for (const line of lines) {
    content.push(`<${utf16Hex(line)}> Tj`);
    content.push(`0 -${PDF_LINE_HEIGHT} Td`);
  }
  content.push('ET');
  return content.join('\n');
}

/**
 * Creates a small self-contained PDF using the standard Adobe-GB1 CJK font.
 * Keeping the text stream hexadecimal avoids corrupting Chinese characters
 * while keeping the export dependency-free in the browser bundle.
 */
export function createAnswerPdfBlob(text: string): Blob {
  const lines: string[] = wrappedLines(text);
  const pageLines: string[][] = [];
  for (let index: number = 0; index < lines.length; index += PDF_LINES_PER_PAGE) {
    pageLines.push(lines.slice(index, index + PDF_LINES_PER_PAGE));
  }
  if (pageLines.length === 0) pageLines.push(['']);

  const pageObjectNumbers: number[] = pageLines.map((_page: string[], index: number): number => 5 + index * 2);
  const objects = new Map<number, string>();
  objects.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  objects.set(2, `<< /Type /Pages /Kids [${pageObjectNumbers.map((value) => `${value} 0 R`).join(' ')}] /Count ${pageLines.length} >>`);
  objects.set(3, '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] >>');
  objects.set(4, '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>');

  pageLines.forEach((page: string[], index: number): void => {
    const pageObject: number = pageObjectNumbers[index]!;
    const contentObject: number = pageObject + 1;
    const stream: string = pageContent(page);
    objects.set(pageObject, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_PAGE_WIDTH} ${PDF_PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObject} 0 R >>`);
    objects.set(contentObject, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });

  const objectCount: number = Math.max(...objects.keys()) + 1;
  const output: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let offset: number = output[0]!.length;
  for (let objectNumber: number = 1; objectNumber < objectCount; objectNumber += 1) {
    const object: string | undefined = objects.get(objectNumber);
    if (!object) continue;
    const serialized: string = `${objectNumber} 0 obj\n${object}\nendobj\n`;
    offsets[objectNumber] = offset;
    output.push(serialized);
    offset += serialized.length;
  }
  const xrefOffset: number = offset;
  output.push(`xref\n0 ${objectCount}\n0000000000 65535 f \n`);
  for (let objectNumber: number = 1; objectNumber < objectCount; objectNumber += 1) {
    output.push(`${String(offsets[objectNumber] ?? 0).padStart(10, '0')} 00000 n \n`);
  }
  output.push(`trailer\n<< /Size ${objectCount} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return new Blob([output.join('')], { type: 'application/pdf' });
}
