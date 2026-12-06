import readline from "node:readline";
import { SERVER_INFO } from "../src/core/runtime-state.mjs";
import { closeDbQuietly } from "../src/core/db.mjs";
import { TOOL_DEFINITIONS } from "../src/core/tool-definitions.mjs";
import { executeCodeMode, executePoll, executeSearch, executeStats } from "../src/core/exec-handlers.mjs";
import { executeHandoff } from "../src/core/handoff-create.mjs";
import { executeResume } from "../src/core/handoff-resume.mjs";

function sendResponse(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function sendError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

async function handleRequest(req) {
  if (!req || typeof req !== "object") return;
  const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== null && req.id !== undefined;
  const { id, method, params } = req;
  if (!hasId) return;

  try {
    if (method === "initialize") {
      sendResponse(id, {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    if (method === "ping") {
      sendResponse(id, {});
      return;
    }
    if (method === "tools/list") {
      sendResponse(id, { tools: TOOL_DEFINITIONS });
      return;
    }
    if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments ?? {};
      let outcome;
      if (toolName === "save_token_exec") outcome = await executeCodeMode(args);
      else if (toolName === "save_token_poll") outcome = await executePoll(args);
      else if (toolName === "save_token_search") outcome = executeSearch(args);
      else if (toolName === "save_token_handoff") outcome = await executeHandoff(args);
      else if (toolName === "save_token_resume") outcome = await executeResume(args);
      else if (toolName === "save_token_stats") outcome = executeStats();
      else outcome = { isError: true, text: `Unknown tool: ${toolName}` };

      sendResponse(id, {
        content: [{ type: "text", text: outcome.text }],
        isError: outcome.isError,
      });
      return;
    }
    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err?.message || String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[save-token] Invalid JSON input: ${err.message}\n`);
    return;
  }
  handleRequest(parsed).catch((err) => {
    process.stderr.write(`[save-token] Unhandled error: ${err?.stack || err}\n`);
  });
});

rl.on("close", closeDbQuietly);
process.on("SIGINT", () => { closeDbQuietly(); process.exit(0); });
process.on("SIGTERM", () => { closeDbQuietly(); process.exit(0); });
