import { startMcpStdioServer } from '../mcp/server.js';

startMcpStdioServer().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[weibogroup-mcp] startup failed: ${message}\n`);
  process.exitCode = 1;
});
