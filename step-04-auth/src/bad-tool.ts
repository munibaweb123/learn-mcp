import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * INTENTIONALLY BAD TOOL — teaching counter-example only.
 *
 * This factory exists to show, side by side with `create_note` in
 * `server.ts`, what a vague name, a missing description and a loose schema do
 * to tool selection. It is never imported by `index.ts` and must never be
 * registered in the production server: doing so would add a second, ambiguous
 * way to save a note and make the real tool harder for the model to choose.
 *
 * The flaws are deliberate:
 *   - `save` does not contain the user's word "note";
 *   - there is no description at all;
 *   - `content` is optional, unbounded and undescribed, so the model gets no
 *     guidance about a title, a body or limits;
 *   - there is no output schema and no useful result to confirm what happened.
 */
export function createBadToolServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04-bad-tool",
    version: "0.0.0",
  });

  server.registerTool(
    "save",
    {
      inputSchema: z.object({
        content: z.string().optional(),
      }),
    },
    async () => ({
      content: [{ type: "text", text: "Saved." }],
    }),
  );

  return server;
}
