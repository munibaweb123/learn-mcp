import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds one MCP server with this step's tools.
 *
 * The stateless handler in `index.ts` calls this function once per request, so
 * nothing here may live at module scope: two requests that run at the same time
 * must never be able to see each other's arguments or replies.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  // Tool 1: greet. Both tools are read-only, so hosts such as ChatGPT can call
  // them without asking the user to confirm.
  server.registerTool(
    "greet",
    {
      title: "Greet a person",
      description:
        "Return a friendly greeting for one person by name. Use it when the user says hello, asks to be greeted, or asks how they are addressed.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe('The name of the person to greet, for example "Ayesha".'),
      }),
      outputSchema: z.object({
        name: z.string(),
        greeting: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ name }) => {
      const person = name.trim();
      const greeting = `Hello, ${person}! Welcome to Stockroom's MCP server.`;

      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { name: person, greeting },
      };
    },
  );

  // Tool 2: get_time. A second tool exists so the model has to choose between
  // them, which is where clear descriptions matter.
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        'Return the current date and time, optionally in a named IANA time zone such as "Asia/Karachi" or "America/New_York". Use it for any question about the current time, today\'s date, or what time it is somewhere else.',
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            'IANA time zone name, for example "Asia/Karachi". Omit it to get UTC.',
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        formatted: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ timezone }) => {
      const zone = timezone?.trim() || "UTC";

      // Intl throws a RangeError for an unknown zone. Turning that into a normal
      // tool error (isError: true) lets the model read the message and correct
      // itself instead of failing the whole request.
      let formatter: Intl.DateTimeFormat;
      try {
        formatter = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
          timeZoneName: "short",
        });
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `Unknown time zone "${zone}". Use an IANA name such as "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
          isError: true,
        };
      }

      const now = new Date();
      const formatted = formatter.format(now);

      return {
        content: [{ type: "text", text: `It is ${formatted} in ${zone}.` }],
        structuredContent: {
          timezone: zone,
          iso: now.toISOString(),
          formatted,
        },
      };
    },
  );

  return server;
}
