// Regenerate embedded prompt data when the shared Viewer prompt catalog changes.
// Run with: node --import tsx analysisworker/catalog_gen.mjs
import { writeFileSync } from 'node:fs';
import { UNREAD_SUMMARY_TASK } from '../src/llm/prompts/summary.ts';
import { PromptCatalog } from '../src/llm/prompts/catalog.ts';
import {
  LLM_MODEL_BUDGET_PRESETS,
  LLM_PROVIDER_PRESETS,
  LLM_PROVIDER_TEMPLATES,
} from '../src/llm/config.ts';
import { PgDialect } from 'drizzle-orm/pg-core';
import { MSGTYPE_ALIASES, mediaTypeCondition } from '../src/db/utils.ts';
// The constants and SQL fragments originate in the compile-time media catalog.
const dialect = new PgDialect();
const media = Object.fromEntries(
  Object.keys(MSGTYPE_ALIASES).map((key) => {
    const query = dialect.sqlToQuery(mediaTypeCondition(key).inlineParams());
    return [key, query.sql.replaceAll('"messages".', 'm.')];
  }),
);
const prompts = { system: PromptCatalog.system(), unread: UNREAD_SUMMARY_TASK };
for (const tk of [false, true]) {
  const notice = tk
    ? '本次初始证据样本已包含发送人 tombkeeper 的消息；即使这些消息分布在不同分段，也必须在最终答案中按对应核心话题嵌入“TK老师观点”，不得在日报末尾统一汇总。'
    : '';
  prompts['ask' + Number(tk)] = PromptCatalog.ask('QUESTION', tk, notice).task;
  for (const tools of [false, true])
    for (const custom of [false, true]) {
      prompts['summary' + Number(tk) + Number(tools) + Number(custom)] = PromptCatalog.summary({
        customPrompt: custom ? 'CUSTOM' : '',
        allowTools: tools,
        hasTombkeeper: tk,
        tombkeeperNotice: notice,
      }).task;
    }
}
prompts.chunk = PromptCatalog.chunk(1233, 5678, 'TASK').task;
writeFileSync(
  new URL('./catalog.json', import.meta.url),
  JSON.stringify(
    {
      media,
      prompts,
      presets: LLM_PROVIDER_PRESETS,
      budgets: LLM_MODEL_BUDGET_PRESETS,
      providerTemplates: LLM_PROVIDER_TEMPLATES,
    },
    null,
    2,
  ) + '\n',
);
