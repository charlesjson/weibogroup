import { composeAskTask } from './ask.js';
import { CHUNK_DIGEST_TEMPLATE_ID, composeChunkDigestInstruction } from './chunk-digest.js';
import { CONVERSATION_POLICY_ID, CONVERSATION_SYSTEM_PROMPT } from './policy.js';
import { composeSummaryTask } from './summary.js';
import { promptTemplateForOperation, PROMPT_TEMPLATE_VERSION } from './metadata.js';

export interface PromptTemplateMetadata {
  id: string;
  version: number;
}

export interface PromptComposition {
  system: string;
  task: string;
  template: PromptTemplateMetadata;
  policy: PromptTemplateMetadata;
}

export const PromptCatalog = {
  system(): string {
    return CONVERSATION_SYSTEM_PROMPT;
  },
  summary(input: {
    customPrompt?: string;
    allowTools: boolean;
    hasTombkeeper: boolean;
    tombkeeperNotice?: string;
  }): PromptComposition {
    return {
      system: CONVERSATION_SYSTEM_PROMPT,
      task: composeSummaryTask(input),
      template: promptTemplateForOperation('summary'),
      policy: { id: CONVERSATION_POLICY_ID, version: PROMPT_TEMPLATE_VERSION },
    };
  },
  ask(question: string, hasTombkeeper: boolean, tombkeeperNotice = ''): PromptComposition {
    return {
      system: CONVERSATION_SYSTEM_PROMPT,
      task: composeAskTask(question, hasTombkeeper, tombkeeperNotice),
      template: promptTemplateForOperation('ask'),
      policy: { id: CONVERSATION_POLICY_ID, version: PROMPT_TEMPLATE_VERSION },
    };
  },
  chunk(index: number, total: number, task: string): PromptComposition {
    return {
      system: CONVERSATION_SYSTEM_PROMPT,
      task: composeChunkDigestInstruction(index, total, task),
      template: { id: CHUNK_DIGEST_TEMPLATE_ID, version: PROMPT_TEMPLATE_VERSION },
      policy: { id: CONVERSATION_POLICY_ID, version: PROMPT_TEMPLATE_VERSION },
    };
  },
} satisfies Record<'summary' | 'ask' | 'chunk', (...args: never[]) => PromptComposition> & {
  system(): string;
};
