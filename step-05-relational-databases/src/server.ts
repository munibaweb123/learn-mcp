import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import { safeDatabaseLogFields } from "./db/errors";
import {
  SALES_QUESTIONS,
  salesQuestionTitle,
  SeedConflictError,
  type SalesStore,
} from "./sales-store";
import type { OrganizationMember, TenantStore } from "./tenant-store";

/**
 * Builds one MCP server with this step's sales tools.
 *
 * The stateless handler in `index.ts` calls this function once per request, so
 * nothing here may live at module scope: two requests that run at the same
 * time must never see each other's arguments or replies.
 *
 * Every sales query gets its organization from the verified access token
 * (`deps.auth.extra.orgId`), never from a tool argument.
 */

/** Only public profile fields: no account, session or OAuth data. */
const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

const salesRowSchema = z.record(z.string(), z.unknown());

const seedSummarySchema = z.object({
  flatSales: z.number(),
  salesLines: z.number(),
  salesLineProducts: z.number(),
  twoNfOrderHeaders: z.number(),
  twoNfOrderLines: z.number(),
  twoNfLineProducts: z.number(),
  twoNfProductCatalog: z.number(),
  customers: z.number(),
  categories: z.number(),
  products: z.number(),
  orders: z.number(),
  orderItems: z.number(),
  unallocated: z.number(),
  registry: z.number(),
  itemQuantity: z.number(),
  itemRevenue: z.string(),
  customerEmails: z.number(),
  productKeys: z.number(),
  orderIds: z.number(),
});

/**
 * Turns one stored value into a single readable line.
 *
 * Names come from users, so they can contain line breaks, control characters
 * or runs of whitespace. Left alone, a name could add a fake bullet line to the
 * list. Everything is flattened to one trimmed line, and an empty result gets
 * an explicit fallback instead of an awkward gap.
 */
function formatMemberField(value: string | undefined, fallback: string): string {
  if (typeof value !== "string") return fallback;

  const normalized = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return normalized || fallback;
}

/**
 * The readable twin of `structuredContent.members`. Hosts that render only
 * text content still need the person's details, not just a count.
 */
export function formatMemberListText(members: OrganizationMember[]): string {
  if (members.length === 0) return "No members were found in your company.";

  const lines = members.map((member) => {
    const name = formatMemberField(member.name, "(no name)");
    const email = formatMemberField(member.email, "(no email)");
    const role = formatMemberField(member.role, "unknown role");
    const joinedAt = formatMemberField(member.joinedAt, "(unknown date)");

    return `- ${name} <${email}> (${role}), joined ${joinedAt}`;
  });

  return `Found ${members.length} ${members.length === 1 ? "member" : "members"} in your company.\n${lines.join("\n")}`;
}

/** One consistent shape for every recoverable tool error. */
function toolError(text: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

export type AuthScope = { orgId: string; userId: string };

/**
 * The verified caller, reduced to the two values that scope tenant data.
 *
 * Both come from `protectMcpRequest`, which read them from the checked access
 * token and re-checked the membership in D1. They are never read from tool
 * arguments. A missing value returns undefined so every caller can fail closed
 * before it touches the database.
 */
export function requestScopeFromAuth(auth: AuthInfo | undefined): AuthScope | undefined {
  const extra = auth?.extra;
  const orgId = typeof extra?.orgId === "string" ? extra.orgId : undefined;
  const userId = typeof extra?.userId === "string" ? extra.userId : undefined;

  return orgId && userId ? { orgId, userId } : undefined;
}

/**
 * `parseRoles` normalizes roles into a comma-separated string such as
 * "admin,member". Match whole entries, never a substring.
 */
function hasAdminRole(role: string | undefined): boolean {
  return role?.split(",").some((entry) => entry.trim() === "admin") ?? false;
}

export type MemberAdminContext =
  | { ok: true; orgId: string }
  | { ok: false; reason: "missing-identity" | "not-admin" };

// The same safe shape the tenant keys require. The organization ID is bound as
// a SQL parameter, but rejecting unexpected values keeps one identity rule
// across the server and fails closed before any query.
const SAFE_IDENTITY_SEGMENT = /^[A-Za-z0-9._~-]+$/;

/**
 * The caller of `list_company_members`, resolved only from the verified request
 * context. `mcp-auth.ts` re-reads the membership from D1 on every request, so
 * the role here is current even when the access token is old.
 */
export function memberAdminContext(auth: AuthInfo | undefined): MemberAdminContext {
  const scope = requestScopeFromAuth(auth);
  if (
    !scope ||
    !SAFE_IDENTITY_SEGMENT.test(scope.orgId) ||
    !SAFE_IDENTITY_SEGMENT.test(scope.userId)
  ) {
    return { ok: false, reason: "missing-identity" };
  }

  const role = typeof auth?.extra?.role === "string" ? auth.extra.role : undefined;
  return hasAdminRole(role)
    ? { ok: true, orgId: scope.orgId }
    : { ok: false, reason: "not-admin" };
}

/**
 * Logs the cause of a sales query failure for the operator. Tool arguments and
 * row values never reach the log; `safeDatabaseLogFields` keeps only safe
 * database error fields.
 */
function logSalesFailure(tool: string, error: unknown): void {
  console.error(`[sales] ${tool} failed`, safeDatabaseLogFields(error));
}

/**
 * What the server needs from the code that hosts it.
 */
export type ServerDeps = {
  /**
   * The verified caller for this request, from `protectMcpRequest`. Its
   * `extra` holds the user, company and role that were re-checked in D1.
   */
  auth?: AuthInfo;
  /** Tenant-scoped D1 reads, supplied by the Worker entry point. */
  tenants: TenantStore;
  /** Fixed, organization-scoped sales queries. */
  sales: SalesStore;
};

export function createServer(deps: ServerDeps): McpServer {
  const scope = requestScopeFromAuth(deps.auth);
  const missingScopeError = toolError(
    "This request has no verified user and company context, so sales data cannot be read. Sign in again and retry. Nothing was changed.",
  );

  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "1.0.0",
  });

  // Tool annotations are hints for the host, not rules the server enforces.
  // All three sales tools are read-only and take no organization argument.

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Explain the sales database design: the 3NF business tables, their columns, keys and relationships, plus the retained 2NF teaching tables. It returns structure only, never customer rows or another company's data. Use it when the user asks how the sales data is organized or why order items keep their own price.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(salesRowSchema),
        constraints: z.array(salesRowSchema),
        indexes: z.array(salesRowSchema),
        note: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!scope) return missingScopeError;

      try {
        const schema = await deps.sales.describeSchema();
        return {
          content: [
            {
              type: "text",
              text: `Described ${schema.tables.length} sales tables with their keys and indexes. ${schema.note}`,
            },
          ],
          structuredContent: schema,
        };
      } catch (error) {
        logSalesFailure("describe_schema", error);
        return toolError(
          "Could not describe the sales schema because the database is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description:
        "Answer one of ten named sales questions with a fixed, parameterized query scoped to the signed-in company: monthly_revenue, top_products, best_customers, revenue_by_category, orders_by_month, average_order_value, customer_city_breakdown, category_share, repeat_customers, product_month_trend. Use it for revenue, rankings, breakdowns and trends. It never accepts or writes SQL.",
      inputSchema: z.object({
        question: z
          .enum(SALES_QUESTIONS)
          .describe("Which named question to run. Choose from the ten listed in the tool description."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Maximum rows for ranking questions. Between 1 and 100; defaults to 20."),
      }),
      outputSchema: z.object({
        question: z.string(),
        rowCount: z.number(),
        rows: z.array(salesRowSchema),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      if (!scope) return missingScopeError;

      try {
        const answer = await deps.sales.answerBusinessQuestion(scope.orgId, question, {
          limit,
        });
        return {
          content: [
            {
              type: "text",
              text: `${salesQuestionTitle(question)} returned ${answer.rowCount} row(s) for your company.`,
            },
          ],
          structuredContent: answer,
        };
      } catch (error) {
        logSalesFailure("answer_business_question", error);
        return toolError(
          "Could not answer that sales question because the database is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the 2NF and 3NF designs",
      description:
        "Compare the retained 2NF teaching model with the final 3NF model for the signed-in company: source lines, product occurrences, dispositions, order items, quarantine and reconciled quantities. Use it to explain why normalization matters and where the two designs differ.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        twoNf: z.object({
          orderLines: z.number(),
          productOccurrences: z.number(),
        }),
        threeNf: z.object({
          registry: z.number(),
          orderItems: z.number(),
          quarantined: z.number(),
          normalizedQuantity: z.number(),
          quarantinedQuantity: z.number(),
        }),
        notes: z.array(z.string()),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!scope) return missingScopeError;

      try {
        const comparison = await deps.sales.compareDesigns(scope.orgId);
        return {
          content: [
            {
              type: "text",
              text: `2NF: ${comparison.twoNf.orderLines} source lines and ${comparison.twoNf.productOccurrences} product occurrences. 3NF: ${comparison.threeNf.registry} dispositions (${comparison.threeNf.orderItems} order items, ${comparison.threeNf.quarantined} quarantined), with ${comparison.threeNf.normalizedQuantity} normalized and ${comparison.threeNf.quarantinedQuantity} quarantined quantity.`,
            },
          ],
          structuredContent: comparison,
        };
      } catch (error) {
        logSalesFailure("compare_designs", error);
        return toolError(
          "Could not compare the designs because the database is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }
    },
  );

  // Admin-only write: the company and role come from the verified request,
  // never from arguments. The tool previews by default and writes only with
  // confirm=true, inside the store's locked transaction.
  server.registerTool(
    "seed_demo_sales",
    {
      title: "Seed the demo sales data",
      description:
        "Admin-only. Copy the demo sales sample (staging, normalized sales, and the two quarantined lines) into the signed-in user's company so business questions have data. It previews by default and writes only with confirm=true. It takes no company or user arguments, and it never overwrites differing data.",
      inputSchema: z.object({
        confirm: z
          .boolean()
          .default(false)
          .describe("False (default) previews. True performs the seed for the signed-in admin's company."),
      }),
      outputSchema: z.object({
        sourceOrgId: z.string(),
        targetOrgId: z.string(),
        dryRun: z.boolean(),
        alreadySeeded: z.boolean(),
        conflict: z.boolean(),
        target: seedSummarySchema,
        demo: seedSummarySchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirm }) => {
      const caller = memberAdminContext(deps.auth);

      if (!caller.ok && caller.reason === "missing-identity") {
        return toolError(
          "This request has no verified user and company context. Sign in again and retry. Nothing was changed.",
        );
      }

      if (!caller.ok) {
        return toolError(
          "Admin permission required (403): only a company admin can seed sales data. Ask an admin of your company for help.",
        );
      }

      try {
        const result = await deps.sales.seedDemoSales(caller.orgId, { confirm });

        console.log(
          `[seed] org=${caller.orgId} dryRun=${result.dryRun} alreadySeeded=${result.alreadySeeded} counts=${JSON.stringify({
            orders: result.target.orders,
            orderItems: result.target.orderItems,
            unallocated: result.target.unallocated,
            registry: result.target.registry,
          })}`,
        );

        const text = result.dryRun
          ? `Preview for your company: ${result.target.orders} orders, ${result.target.orderItems} order items and ${result.target.unallocated} quarantined lines.${result.conflict ? " Existing data differs from the demo seed, so a confirmed run would refuse." : " Call again with confirm=true to seed."}`
          : result.alreadySeeded
            ? `Your company already has the demo sales data: ${result.target.orders} orders, ${result.target.orderItems} order items and ${result.target.unallocated} quarantined lines. Nothing changed.`
            : `Seeded your company: ${result.target.orders} orders, ${result.target.orderItems} order items and ${result.target.unallocated} quarantined lines.`;

        return {
          content: [{ type: "text", text }],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof SeedConflictError) {
          return toolError(error.message);
        }
        logSalesFailure("seed_demo_sales", error);
        return toolError(
          "Could not seed the demo sales data because the database is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }
    },
  );

  // Read tool: proves which verified identity this request runs as. It reads
  // only `deps.auth`, never tool arguments, and the company and role were
  // re-checked against D1 by the gate before the server was built.
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Return the signed-in user's ID, the company (tenant) ID from the verified access token, and their current role in that company. Use it when you need to know which company this conversation is acting for; it takes no arguments and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string(),
        orgId: z.string(),
        role: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const extra = deps.auth?.extra;
      const userId = typeof extra?.userId === "string" ? extra.userId : undefined;
      const orgId = typeof extra?.orgId === "string" ? extra.orgId : undefined;
      const role = typeof extra?.role === "string" ? extra.role : undefined;

      if (!userId || !orgId || !role) {
        return toolError(
          "This request has no verified user and company context, so whoami cannot answer. Sign in again and retry. Nothing was changed.",
        );
      }

      return {
        content: [
          {
            type: "text",
            text: `Signed in as user ${userId} in company ${orgId} with role ${role}.`,
          },
        ],
        structuredContent: { userId, orgId, role },
      };
    },
  );

  // Admin-only read: the company comes from the verified request, never from
  // the tool's arguments, and the role was re-read from D1 by the gate.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Admin-only. List the people in the signed-in user's company, with their name, email, role and join date. The company comes from the verified access token; this tool takes no company or user arguments and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(companyMemberSchema) }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const caller = memberAdminContext(deps.auth);

      if (!caller.ok && caller.reason === "missing-identity") {
        return toolError(
          "This request has no verified user and company context. Sign in again and retry. Nothing was changed.",
        );
      }

      if (!caller.ok) {
        return toolError(
          "Admin permission required (403): only a company admin can list company members. Ask an admin of your company for help.",
        );
      }

      let members: OrganizationMember[];
      try {
        members = await deps.tenants.listOrganizationMembers(caller.orgId);
      } catch (error) {
        console.error("[members] list_company_members failed:", error);
        return toolError("Could not list company members. Try again in a moment.");
      }

      return {
        content: [
          {
            type: "text",
            text: formatMemberListText(members),
          },
        ],
        structuredContent: { members },
      };
    },
  );

  return server;
}
