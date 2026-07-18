import { mcpStartupFailureMessage, startMcpStdioServer } from '../mcp/server.js';

startMcpStdioServer().catch((error: unknown) => {
  process.stderr.write(`[weibogroup-mcp] startup failed: ${mcpStartupFailureMessage(error)}\n`);
  process.exitCode = 1;
});
