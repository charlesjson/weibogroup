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
const PDF_LINE_HEIGHT: number = 15;
const PDF_WRAP_CHARACTERS: number = 62;
const PDF_LINES_PER_PAGE: number = 49;

function oneLine(value: string | null | undefined, fallback: string): string {
  const normalized: string = (value ?? '').replace(/[\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return normalized || fallback;
}

function markdownValue(value: string | null | undefined, fallback: string): string {
  return oneLine(value, fallback).replaceAll('|', '\\|');
}

export function buildAnswerMarkdown(
  document: AnswerExportDocument,
  labels: Partial<AnswerExportLabels> = {},
): string {
  const mergedLabels: AnswerExportLabels = { ...DEFAULT_LABELS, ...labels };
  const question: string = oneLine(document.question, mergedLabels.noQuestion);
  const model: string = oneLine(document.model, mergedLabels.unknown);
  const answer: string = document.answer.trim() || mergedLabels.unknown;
  return [
    `# ${oneLine(document.title, mergedLabels.answer)}`,
    '',
    `| ${mergedLabels.kind} | ${markdownValue(document.kind, mergedLabels.unknown)} |`,
    `| --- | --- |`,
    `| ${mergedLabels.question} | ${markdownValue(question, mergedLabels.unknown)} |`,
    `| ${mergedLabels.range} | ${markdownValue(document.range, mergedLabels.unknown)} |`,
    `| ${mergedLabels.status} | ${markdownValue(document.status, mergedLabels.unknown)} |`,
    `| ${mergedLabels.model} | ${markdownValue(model, mergedLabels.unknown)} |`,
    `| ${mergedLabels.createdAt} | ${markdownValue(document.createdAt, mergedLabels.unknown)} |`,
    `| ${mergedLabels.finishedAt} | ${markdownValue(document.finishedAt, mergedLabels.unknown)} |`,
    '',
    `## ${mergedLabels.answer}`,
    '',
    answer,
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

function wrapLine(line: string, maximumCharacters: number): string[] {
  const characters: string[] = Array.from(line);
  if (characters.length === 0) return [''];
  const result: string[] = [];
  for (let start: number = 0; start < characters.length; start += maximumCharacters) {
    result.push(characters.slice(start, start + maximumCharacters).join(''));
  }
  return result;
}

function wrappedLines(text: string): string[] {
  const result: string[] = [];
  for (const line of text.replace(/\r\n?/gu, '\n').split('\n')) {
    result.push(...wrapLine(line, PDF_WRAP_CHARACTERS));
  }
  return result.length > 0 ? result : [''];
}

function pageContent(lines: readonly string[]): string {
  const content: string[] = [
    'BT',
    '/F1 10 Tf',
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
export function createAnswerPdfBlob(markdown: string): Blob {
  const lines: string[] = wrappedLines(markdown);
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

export function downloadBlob(blob: Blob, filename: string): void {
  const url: string = URL.createObjectURL(blob);
  const anchor: HTMLAnchorElement = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
