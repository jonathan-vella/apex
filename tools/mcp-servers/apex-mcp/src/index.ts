import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { logStderr } from "./paths.js";
import { createApexMcpServer } from "./server.js";

serveStdio(createApexMcpServer, {
  legacy: "serve",
  onerror: (err) => {
    logStderr("error", "apex-mcp stdio error", { error: err.message });
  },
});
