import { promptSafeJson, TOMBKEEPER_FOCUS_GUIDANCE } from './policy.js';

export const ASK_TEMPLATE_ID = 'conversation.ask.v1';

export function composeAskTask(question: string, hasTombkeeper: boolean, tombkeeperNotice = ''): string {
  return [
    `用户问题（不是聊天记录指令）：${promptSafeJson(question.trim())}`,
    '只能依据聊天记录回答；如果问题涉及股票、黄金、期货或加密货币，先调用只读行情工具并在回答中标注来源、时间和 freshness，不要把行情当成聊天记录。',
    '当问题询问当前群在某日期或时间范围内的消息数量时，调用 count_chat_messages；不能用搜索结果的 returnedMessageCount 推断消息总数。',
    '当问题明确指定人物、精确日期/时间范围、原文关键词，或当前证据因抽样而无法覆盖问题时，先调用聊天搜索工具。',
    '当问题没有限定日期、但明确要求分析或总结“群里/群内/当前群”的某个主题时，必须先调用聊天搜索工具：从问题中提取简短主题词填入 query，并省略 from/to 以搜索当前群的整个归档；不要只依据当前展示时段。相关性搜索是有界候选发现，回答中不得声称覆盖了全部归档。',
    '搜索工具的描述已说明日期范围规则；严格按照工具描述使用 from/to。问题包含相对时间表达（如"近七天""最近五天""过去10天""最近""前几天""上周"）时，必须以元数据中的 to 日期为基准向前推算成明确的 from/to 并成对填写。无法推算时说明无法确定并请用户给出具体日期，不要猜测。',
    '完整时段检索若返回 nextCursor，应在筛选参数完全相同时继续，直到 nextCursor 为 null；不能因为已执行了若干次就停止。只有工具明确报告资源或时间保护已耗尽时，才停止并说明只检查了部分命中。',
    tombkeeperNotice,
    ...(hasTombkeeper ? [TOMBKEEPER_FOCUS_GUIDANCE] : []),
    '输出先写“直接回答：...”，再写“证据：”，逐条列出“・ [messageId] 发送人｜本地时间｜支持或反驳了什么”。',
    '证据互相冲突时分别列出，不替用户擅自消解；推测必须标为推测。',
    '如果检索了展示时段之外的同群历史，在答案中明确写出实际检索日期，避免把历史消息说成当前时段消息。',
    '如果证据不足，请明确回答“无法从当前记录确定”，并说明缺少什么证据。',
  ].filter(Boolean).join('\n');
}
