// Boundary module: the ONLY place (besides ../types.ts) allowed to import
// backend code. Components use this re-export so the frontend has a single,
// auditable surface into `src/` instead of deep relative reaches.
export { resolveChatTarget } from '@backend/services/telegram/targets';
