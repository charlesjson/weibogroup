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
