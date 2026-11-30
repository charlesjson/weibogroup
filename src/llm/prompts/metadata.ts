import type { AiAnalysisKind } from '../../db/repo/ai-analysis-jobs.js';
import { ASK_TEMPLATE_ID } from './ask.js';
import { SUMMARY_TEMPLATE_ID } from './summary.js';

export interface PromptOperationMetadata {
  id: string;
  version: number;
}
export const PROMPT_TEMPLATE_VERSION = 1 satisfies number;
/** Snapshot marker for pre-catalog ask jobs whose operation was question-routed at runtime. */
export const LEGACY_ASK_ROUTING_TEMPLATE_ID = 'conversation.legacy-ask-routing.v1' satisfies string;
export const LEGACY_ASK_ROUTING_TEMPLATE_VERSION = 1 satisfies number;

export type PromptSnapshotOperation = AiAnalysisKind | 'legacy-ask-routing';

export function promptTemplateForOperation(kind: AiAnalysisKind): PromptOperationMetadata {
  return {
    id: kind === 'summary' ? SUMMARY_TEMPLATE_ID : ASK_TEMPLATE_ID,
    version: PROMPT_TEMPLATE_VERSION,
  };
}

export function promptOperationForSnapshot(id: string, version: number): PromptSnapshotOperation {
  if (id === LEGACY_ASK_ROUTING_TEMPLATE_ID) {
    if (version !== LEGACY_ASK_ROUTING_TEMPLATE_VERSION) {
      throw new Error(`Unsupported AI prompt template version: ${id}@v${version}`);
    }
    return 'legacy-ask-routing';
  }
  if (version !== PROMPT_TEMPLATE_VERSION) {
    throw new Error(`Unsupported AI prompt template version: ${id}@v${version}`);
  }
  if (id === SUMMARY_TEMPLATE_ID) return 'summary';
  if (id === ASK_TEMPLATE_ID) return 'ask';
  throw new Error(`Unsupported AI prompt template: ${id}@v${version}`);
}
