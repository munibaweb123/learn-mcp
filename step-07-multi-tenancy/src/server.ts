import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import { safeDatabaseLogFields } from "./db/errors";
import {
  organizationCurrencySchema,
  organizationTimezoneSchema,
} from "./organization-settings";
import { SALES_QUESTIONS, salesQuestionTitle, type SalesStore } from "./sales-store";
import type { SettingsCache } from "./settings-cache";
import { parseMembershipRoles } from "./tenant";
import type {
  OrganizationMember,
  OrganizationSettings,
  TenantStore,
} from "./tenant-store";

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

/** The roles that may change a company's settings. */
const SETTINGS_WRITE_ROLES: ReadonlySet<string> = new Set(["owner", "admin"]);
/** Every role Better Auth's organization plugin can grant. */
const SUPPORTED_MEMBERSHIP_ROLES: ReadonlySet<string> = new Set(["owner", "admin", "member"]);

export type SettingsWriteContext =
  | { ok: true; orgId: string; userId: string; role: "owner" | "admin" }
  | { ok: false; reason: "missing-identity" | "not-authorized" };

/**
 * The caller of `update_company_settings`, resolved only from the verified
 * request context at the point of use.
 *
 * `protectMcpRequest` re-reads the membership from D1 on every request and
 * stores the current role in `AuthInfo.extra`, so this check never trusts a
 * role captured when a token was issued, and never a role sent as a tool
 * argument. Only an exact `owner` or `admin` may write; a `member`, a
 * mixed-case role or any unsupported role is refused.
 */
export function settingsWriteContext(auth: AuthInfo | undefined): SettingsWriteContext {
  const scope = requestScopeFromAuth(auth);
  if (
    !scope ||
    !SAFE_IDENTITY_SEGMENT.test(scope.orgId) ||
    !SAFE_IDENTITY_SEGMENT.test(scope.userId)
  ) {
    return { ok: false, reason: "missing-identity" };
  }

  const roles = parseMembershipRoles(auth?.extra?.role);
  if (
    roles.length === 0 ||
    roles.some((role) => !SUPPORTED_MEMBERSHIP_ROLES.has(role))
  ) {
    return { ok: false, reason: "not-authorized" };
  }

  const role = roles.find((entry) => SETTINGS_WRITE_ROLES.has(entry));
  return role === "owner" || role === "admin"
    ? { ok: true, orgId: scope.orgId, userId: scope.userId, role }
    : { ok: false, reason: "not-authorized" };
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
 * Gives each tool the right database context without ever exposing a client or
 * a company ID to the tool arguments.
 */
export type SalesRunner = {
  /** One transaction with the company set for that transaction only. */
  tenant<T>(
    scope: AuthScope,
    work: (sales: SalesStore) => Promise<T>,
    options?: { readOnly?: boolean },
  ): Promise<T>;
  /** Catalog-only inspection; it never reads business rows. */
  catalog<T>(work: (sales: SalesStore) => Promise<T>): Promise<T>;
};

/**
 * What the server needs from the code that hosts it.
 */
export type ServerDeps = {
  /**
   * The verified caller for this request, from `protectMcpRequest`. Its
   * `extra` holds the user, company and role that were re-checked in D1.
   */
  auth?: AuthInfo;
  /** Tenant-scoped D1 reads and writes, supplied by the Worker entry point. */
  tenants: TenantStore;
  /** Tenant-prefixed KV settings cache, supplied by the Worker entry point. */
  cache: SettingsCache;
  /** Tenant-scoped and catalog sales access, supplied by the Worker entry point. */
  sales: SalesRunner;
};

export function createServer(deps: ServerDeps): McpServer {
  const scope = requestScopeFromAuth(deps.auth);
  const missingScopeError = toolError(
    "This request has no verified user and company context, so sales data cannot be read. Sign in again and retry. Nothing was changed.",
  );

  const server = new McpServer({
    name: "learn-mcp-step-07",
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
        const schema = await deps.sales.catalog((sales) => sales.describeSchema());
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
        const answer = await deps.sales.tenant(
          scope,
          (sales) => sales.answerBusinessQuestion(scope.orgId, question, { limit }),
          { readOnly: true },
        );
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
        const comparison = await deps.sales.tenant(
          scope,
          (sales) => sales.compareDesigns(scope.orgId),
          { readOnly: true },
        );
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

  // Read tool: any authenticated member of the company may read its display
  // settings. The company comes from the verified request context, never from
  // the tool's arguments.
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the signed-in user's company display settings: currency and time zone. The company comes from the verified access token; this tool takes no company or user arguments and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        timezone: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const scope = requestScopeFromAuth(deps.auth);

      if (!scope || !SAFE_IDENTITY_SEGMENT.test(scope.orgId)) {
        return toolError(
          "This request has no verified user and company context, so company settings cannot be read. Sign in again and retry. Nothing was changed.",
        );
      }

      try {
        const settings = await deps.tenants.getOrganizationSettings(scope.orgId);

        if (!settings) {
          return toolError(
            "No company settings were found for your company. Ask a company administrator to check it. Nothing was changed.",
          );
        }

        return {
          content: [
            {
              type: "text",
              text: `Company settings: currency ${settings.currency}, time zone ${settings.timezone}.`,
            },
          ],
          structuredContent: {
            currency: settings.currency,
            timezone: settings.timezone,
          },
        };
      } catch (error) {
        console.error("[settings] get_company_settings failed:", safeDatabaseLogFields(error));
        return toolError(
          "Could not read company settings because the server is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }
    },
  );

  // Admin-only write: owner or admin, with the company and current role taken
  // from the verified request at the point of use, never from tool arguments.
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Owner or admin only. Change the signed-in user's company display settings: currency (ISO 4217) and/or time zone (IANA). Provide at least one field. The company comes from the verified access token; this tool takes no company or user arguments and updates only that company's record.",
      inputSchema: z
        .object({
          currency: organizationCurrencySchema
            .optional()
            .describe("New three-letter ISO 4217 currency code, such as USD."),
          timezone: organizationTimezoneSchema
            .optional()
            .describe("New IANA time zone, such as America/New_York."),
        })
        .strict(),
      outputSchema: z.object({
        currency: z.string(),
        timezone: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, timezone }) => {
      const caller = settingsWriteContext(deps.auth);

      if (!caller.ok && caller.reason === "missing-identity") {
        return toolError(
          "This request has no verified user and company context, so company settings cannot be changed. Sign in again and retry. Nothing was changed.",
        );
      }

      if (!caller.ok) {
        return toolError(
          "Admin permission required (403): only a company owner or admin can change company settings. Ask an owner or admin of your company for help. Nothing was changed.",
        );
      }

      // The input schema already checks types, but the handler never relies on
      // a client-side or transport-side check for a write.
      if (currency === undefined && timezone === undefined) {
        return toolError(
          "Provide at least one setting to change: currency, timezone, or both. Nothing was changed.",
        );
      }
      if (
        currency !== undefined &&
        !organizationCurrencySchema.safeParse(currency).success
      ) {
        return toolError(
          "Invalid currency: use a three-letter ISO 4217 code such as USD. Nothing was changed.",
        );
      }
      if (
        timezone !== undefined &&
        !organizationTimezoneSchema.safeParse(timezone).success
      ) {
        return toolError(
          "Invalid time zone: use an IANA name such as Asia/Karachi. Nothing was changed.",
        );
      }

      const values: { currency?: string; timezone?: string } = {};
      if (currency !== undefined) values.currency = currency;
      if (timezone !== undefined) values.timezone = timezone;

      let saved: OrganizationSettings | undefined;
      try {
        saved = await deps.tenants.updateOrganizationSettings(caller.orgId, values);
      } catch (error) {
        console.error(
          "[settings] update_company_settings failed:",
          safeDatabaseLogFields(error),
        );
        return toolError(
          "Could not update company settings because the server is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }

      if (!saved) {
        return toolError(
          "No company settings were found for your company, so nothing was updated. Ask a company administrator to check it.",
        );
      }

      const savedText = `currency ${saved.currency}, time zone ${saved.timezone}`;

      try {
        // Only this company's key: never a global key or another tenant's.
        await deps.cache.invalidate({ orgId: caller.orgId });
      } catch (error) {
        // The database write already succeeded. Report the saved values and
        // the stale-cache risk instead of claiming the update failed.
        console.error(
          "[settings] cache invalidation failed:",
          error instanceof Error ? error.name : "unknown error",
        );
        return {
          content: [
            {
              type: "text",
              text: `Saved company settings: ${savedText}. Warning: the cached copy could not be cleared, so it may stay stale until it expires (up to 5 minutes).`,
            },
          ],
          structuredContent: {
            currency: saved.currency,
            timezone: saved.timezone,
          },
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Updated company settings: ${savedText}.`,
          },
        ],
        structuredContent: {
          currency: saved.currency,
          timezone: saved.timezone,
        },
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
