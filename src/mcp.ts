// The daemon MCP server: the operations of `workbay task …` as tools, one
// stateless server per HTTP request on a run's endpoint.
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { TaskOperation } from "./tasks.ts";

type Perform = (operation: TaskOperation) => Promise<unknown>;

async function reply(perform: Perform, operation: TaskOperation): Promise<CallToolResult> {
  try {
    const result = await perform(operation);
    return { content: [{ type: "text", text: result === undefined ? "ok" : JSON.stringify(result, null, 2) }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
  }
}

function taskServer(perform: Perform): McpServer {
  const server = new McpServer({ name: "workbay", version: "0.0.0" });
  const id = z.string().describe("ticket id");
  server.registerTool("view", { description: "Read a ticket with its relations and comments.", inputSchema: { id } }, ({ id }) =>
    reply(perform, { op: "view", id }),
  );
  server.registerTool("comment", { description: "Comment on the run's ticket.", inputSchema: { id, body: z.string() } }, ({ id, body }) =>
    reply(perform, { op: "comment", id, body }),
  );
  server.registerTool(
    "edit",
    { description: "Change the title or body of the run's ticket.", inputSchema: { id, title: z.string().optional(), body: z.string().optional() } },
    ({ id, title, body }) => reply(perform, { op: "edit", id, ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }) }),
  );
  server.registerTool(
    "create",
    {
      description: "Create a ticket, such as a follow-up of the run's ticket.",
      inputSchema: { title: z.string(), body: z.string(), parent: z.string().optional(), followUpOf: z.string().optional() },
    },
    ({ title, body, parent, followUpOf }) =>
      reply(perform, { op: "create", title, body, ...(parent === undefined ? {} : { parent }), ...(followUpOf === undefined ? {} : { followUpOf }) }),
  );
  server.registerTool("block", { description: "Mark a ticket as blocked by another.", inputSchema: { id, blocker: z.string() } }, ({ id, blocker }) =>
    reply(perform, { op: "block", id, blocker }),
  );
  server.registerTool(
    "needs-human",
    {
      description: "Ask the human a question on the run's ticket, with the steps done, the options and the one you recommend; then end the run.",
      inputSchema: { id, question: z.string(), steps: z.array(z.string()).optional(), options: z.array(z.string()).optional(), recommended: z.string().optional() },
    },
    ({ id, question, steps = [], options = [], recommended }) =>
      reply(perform, { op: "needs-human", id, question, steps, options, ...(recommended === undefined ? {} : { recommended }) }),
  );
  return server;
}

export async function serveMcp(request: IncomingMessage, response: ServerResponse, perform: Perform): Promise<void> {
  const server = taskServer(perform);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.on("close", () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(request, response);
}
