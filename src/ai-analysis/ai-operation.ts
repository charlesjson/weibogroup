import { isConversationSenderQuestion, isConversationSummaryQuestion } from '../llm/conversation.js';
import { resolveQuestionHistoryRange } from './ai-question-range.js';
import type { AiAnalysisKind } from '../db/repo/ai-analysis-jobs.js';

export type ConversationOperationKind = 'summary' | 'ask';
export function resolveConversationPromptOperation(
  kind: AiAnalysisKind,
  question: string | undefined,
  toDate: string,
  timezone: string,
): ConversationOperationKind {
  if (kind === 'summary') return 'summary';
  const range: ReturnType<typeof resolveQuestionHistoryRange> = resolveQuestionHistoryRange(
    question,
    toDate,
    timezone,
  );
  return range?.kind === 'approved' &&
    isConversationSummaryQuestion(question ?? '') &&
    !isConversationSenderQuestion(question ?? '')
    ? 'summary'
    : 'ask';
}
