import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import { safeDatabaseLogFields } from "./db/errors";
import {
  companySettingsSchema, settingsPatch,
} from "./organization-settings";
import { SALES_QUESTIONS, salesQuestionTitle, type SalesStore } from "./sales-store";
import type { SettingsCache } from "./settings-cache";
import { parseMembershipRoles, readMembershipSnapshot } from "./tenant";
import type {
  CompanyMembership,
  OrganizationMember,
  OrganizationSettingsWriteResult,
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
  membershipRef: z.string(),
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

    return `- ${name} <${email}> (${role}), joined ${joinedAt}, reference ${formatMemberField(member.membershipRef, "(unavailable)")}`;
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

/** One company in `list_my_companies`, with nothing the caller cannot see. */
export type AccessibleCompany = {
  orgId: string;
  name: string;
  role: string;
  /** True for the company the verified token of this request speaks for. */
  current: boolean;
};

/**
 * Keeps only the companies the caller can really use right now.
 *
 * A member row alone is not enough: the request gate also requires exactly one
 * row, a supported role and an active registry record. A company that would be
 * refused on the next request is left out instead of being advertised.
 */
export function accessibleCompanies(
  companies: CompanyMembership[],
  currentOrgId: string,
): AccessibleCompany[] {
  return companies.flatMap((company) => {
    if (company.status !== "active") return [];
    if (company.membershipCount !== 1) return [];

    const roles = parseMembershipRoles(company.role);
    if (
      roles.length === 0 ||
      roles.some((role) => !SUPPORTED_MEMBERSHIP_ROLES.has(role))
    ) {
      return [];
    }

    return [
      {
        orgId: company.organizationId,
        name: company.name,
        role: roles.join(","),
        current: company.organizationId === currentOrgId,
      },
    ];
  });
}

/** The readable twin of `structuredContent.companies`. */
export function formatCompanyListText(companies: AccessibleCompany[]): string {
  if (companies.length === 0) {
    return "You are not currently a member of any company you can access. Ask an administrator for an invitation.";
  }

  const lines = companies.map((company) => {
    const name = formatMemberField(company.name, "(no name)");
    const role = formatMemberField(company.role, "unknown role");
    return `- ${name} (${role})${company.current ? ", this conversation" : ""}`;
  });

  return `You can access ${companies.length} ${companies.length === 1 ? "company" : "companies"}. To work in another one, reconnect to this server and choose it; no tool switches company.\n${lines.join("\n")}`;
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
  invite?: (email: string) => Promise<{ url: string; expiresAt: string }>;
  /**
   * The verified caller for this request, from `protectMcpRequest`. Its
   * `extra` holds the user, company and role that were re-checked in D1.
   */
  auth?: AuthInfo;
  /** Tenant-scoped D1 reads and writes, supplied by the Worker entry point. */
  tenants: TenantStore;
  /** Tenant-prefixed KV settings cache, supplied by the Worker entry point. */
  cache: SettingsCache;
  settings: import("./company-settings-store").CompanySettingsStore;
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
        const summary = `${salesQuestionTitle(question)} returned ${answer.rowCount} row(s) for your company.`;

        return {
          content: [
            { type: "text", text: summary },
            { type: "text", text: JSON.stringify(answer) },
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
        "Read the signed-in user's company settings including currency, time zone, fiscal year start and sales threshold. The company comes from the verified access token; this tool takes no company or user arguments and changes nothing.",
      inputSchema: z.strictObject({}),
      outputSchema: companySettingsSchema,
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
        let settings;
        try { settings = await deps.cache.get(scope); } catch { /* KV unavailable */ }
        if (!settings) {
          settings = await deps.settings.get(scope.orgId);
          if (settings) {
            try { await deps.cache.set(scope, settings); } catch { /* still return Neon data */ }
          }
        }

        if (!settings) {
          return toolError(
            "No company settings were found for your company. Ask a company administrator to check it. Nothing was changed.",
          );
        }

        return {
          content: [
            {
              type: "text",
              text: `Company settings: currency ${settings.currency}, time zone ${settings.timezone}, fiscal start ${settings.fiscalYearStart}, sales threshold ${settings.salesThreshold}.`,
            },
          ],
          structuredContent: settings,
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
        "Owner or admin only. Change the signed-in user's company settings including ISO currency, IANA timezone, fiscalYearStart (MM-DD) and salesThreshold (decimal string). Provide at least one field. The company comes from the verified access token; this tool takes no company or user arguments and updates only that company's record.",
      inputSchema: settingsPatch,
      outputSchema: companySettingsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (values) => {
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

      // The snapshot comes only from the trusted AuthInfo.extra. Without it the
      // write cannot be tied to the membership row that was authorized.
      const snapshot = readMembershipSnapshot(deps.auth?.extra);
      if (!snapshot) {
        return toolError(
          "This request has no verified membership context, so company settings cannot be changed. Sign in again and retry. Nothing was changed.",
        );
      }

      if (!Object.values(values).some(v => v !== undefined)) {
        return toolError("Provide at least one setting to change. Nothing was changed.");
      }

      let outcome: OrganizationSettingsWriteResult | undefined;
      try {
        outcome = await deps.settings.update(
          caller.orgId,
          values,
          {
            userId: caller.userId,
            membershipId: snapshot.membershipId,
            roleSnapshot: snapshot.roleSnapshot,
          },
        );
      } catch (error) {
        console.error(
          "[settings] update_company_settings failed:",
          safeDatabaseLogFields(error),
        );
        return toolError(
          "Could not update company settings or confirm the commit. Check the saved values before retrying.",
        );
      }

      if (!outcome) {
        return toolError(
          "No company settings were found for your company, so nothing was updated. Ask a company administrator to check it.",
        );
      }

      if (!outcome.ok) {
        if (outcome.reason === "forbidden") {
          // The role or tenant status changed after the request gate. Do not
          // say which check failed: that would reveal membership details.
          return toolError(
            "Admin permission required (403): only a current owner or admin of an active company can change company settings. Ask an owner or admin of your company for help. Nothing was changed.",
          );
        }

        return toolError(
          "No company settings were found for your company, so nothing was updated. Ask a company administrator to check it.",
        );
      }

      const saved = outcome.settings;

      const savedText = `currency ${saved.currency}, time zone ${saved.timezone}, fiscal start ${saved.fiscalYearStart}, sales threshold ${saved.salesThreshold}`;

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
              text: `Saved company settings: ${savedText}. Warning: the cached copy could not be cleared, so reads may be stale. Each cached copy has a five-minute TTL.`,
            },
          ],
          structuredContent: saved,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Updated company settings: ${savedText}.`,
          },
        ],
        structuredContent: saved,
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
        "Admin-only. List the people in the signed-in user's company, with their name, email, role, join date and membership reference. The company comes from the verified access token; this tool takes no company or user arguments and changes nothing.",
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

  // Read tool: any signed-in member may list their own companies. The user
  // comes from the verified request context, never from tool arguments, and
  // nothing here selects or switches an organization.
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies you currently belong to, with your role in each and which one this conversation is acting for. To work in another company, reconnect to this server and choose it: no tool switches company. It takes no arguments and changes nothing.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            role: z.string(),
            current: z.boolean(),
          }),
        ),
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

      if (
        !scope ||
        !SAFE_IDENTITY_SEGMENT.test(scope.orgId) ||
        !SAFE_IDENTITY_SEGMENT.test(scope.userId)
      ) {
        return toolError(
          "This request has no verified user and company context, so your companies cannot be listed. Sign in again and retry. Nothing was changed.",
        );
      }

      let memberships: CompanyMembership[];
      try {
        // The user ID comes from the verified token. There is no company or
        // user argument to pass, so a caller cannot list someone else's rows.
        memberships = await deps.tenants.listCompanies(scope.userId);
      } catch (error) {
        console.error(
          "[companies] list_my_companies failed:",
          safeDatabaseLogFields(error),
        );
        return toolError(
          "Could not list your companies because the server is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }

      const companies = accessibleCompanies(memberships, scope.orgId);

      return {
        content: [
          {
            type: "text",
            text: formatCompanyListText(companies),
          },
        ],
        structuredContent: { companies },
      };
    },
  );

  server.registerTool("invite_member", {
    title: "Invite a company member",
    description: "Admin only. Create a member-only invitation for this company. Share the private link manually. It expires in 24 hours and requires a signed-in account with matching verified email.",
    inputSchema: z.strictObject({ email: z.email().max(254) }),
    outputSchema: z.object({ url: z.url(), expiresAt: z.iso.datetime() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ email }) => {
    if (!settingsWriteContext(deps.auth).ok || !readMembershipSnapshot(deps.auth?.extra)) {
      return toolError("Admin permission required (403).");
    }
    if (!deps.invite) return toolError("Invitation service unavailable.");
    try {
      const invitation = await deps.invite(email);
      return {
        content: [{ type: "text", text: `Share this link privately with the invitee. It expires at ${invitation.expiresAt}. ${invitation.url}` }],
        structuredContent: invitation,
      };
    } catch {
      return toolError("Invitation refused. Check admin access, company status, membership and pending invitations.");
    }
  });

  // Destructive write: the caller, company and fresh role come from the
  // verified request context. The target membership reference is the only argument, and it
  // is looked up only inside that company. The store's one conditional DELETE
  // enforces the organization scope and the last-owner/last-admin rules.
  server.registerTool(
    "remove_member",
    {
      title: "Remove a company member",
      description:
        "Owner or admin only. Remove one person from the signed-in user's company by their membership reference (as shown by list_company_members). It refuses to remove yourself, an owner unless you are an owner, the last owner or the last admin. The company comes from the verified access token; this tool takes no company or actor arguments.",
      inputSchema: z
        .object({
          membershipRef: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[A-Za-z0-9._~-]+$/, "Use the member's reference, as list_company_members shows it.")
            .describe("The membership reference of the member to remove from your company."),
        })
        .strict(),
      outputSchema: z.object({
        removed: z.object({
          userId: z.string(),
          email: z.string(),
          role: z.string(),
        }),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ membershipRef }) => {
      const caller = settingsWriteContext(deps.auth);

      if (!caller.ok && caller.reason === "missing-identity") {
        return toolError(
          "This request has no verified user and company context, so a member cannot be removed. Sign in again and retry. Nothing was changed.",
        );
      }

      if (!caller.ok) {
        return toolError(
          "Admin permission required (403): only a company owner or admin can remove members. Ask an owner or admin of your company for help. Nothing was changed.",
        );
      }

      // The snapshot comes only from the trusted AuthInfo.extra. The DELETE
      // rechecks this exact row, so a concurrent role or membership change
      // cannot reuse the earlier authorization decision.
      const snapshot = readMembershipSnapshot(deps.auth?.extra);
      if (!snapshot) {
        return toolError(
          "This request has no verified membership context, so a member cannot be removed. Sign in again and retry. Nothing was changed.",
        );
      }

      if (membershipRef === snapshot.membershipId) {
        return toolError(
          "You cannot remove yourself with this tool. Ask another owner or admin of your company if you need to leave. Nothing was changed.",
        );
      }

      let targets: Awaited<ReturnType<TenantStore["findMemberRows"]>>;
      try {
        // The company comes from the verified context, so the same user ID in
        // another company is never returned.
        targets = await deps.tenants.findMemberRows(caller.orgId, membershipRef);
      } catch (error) {
        console.error("[members] remove_member lookup failed:", safeDatabaseLogFields(error));
        return toolError(
          "Could not read that member because the server is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }

      if (targets.length === 0) {
        return toolError(
          "No member with that reference was found in your company. Nothing was changed.",
        );
      }

      if (targets.length > 1) {
        return toolError(
          "That person has more than one membership record in your company, so removal is ambiguous. Ask an administrator to fix the duplicate records first. Nothing was changed.",
        );
      }

      const target = targets[0];
      if (!target || target.id !== membershipRef || target.userId === caller.userId) {
        return toolError("No member with that reference was found in your company. Nothing was changed.");
      }

      const targetRoles = parseMembershipRoles(target.role);
      if (
        targetRoles.length === 0 ||
        targetRoles.some((role) => !SUPPORTED_MEMBERSHIP_ROLES.has(role))
      ) {
        return toolError(
          "That member's role is not supported, so they cannot be removed safely. Ask an administrator to check it. Nothing was changed.",
        );
      }

      // A clearer message than the conditional delete's generic refusal. The
      // delete repeats this rule atomically, so this check is not the guarantee.
      // Read every role, not just the one settingsWriteContext reports as the
      // strongest: a caller may hold both "admin" and "owner".
      if (
        targetRoles.includes("owner") &&
        !parseMembershipRoles(deps.auth?.extra?.role).includes("owner")
      ) {
        return toolError(
          "Owner permission required (403): only an owner can remove another owner. Nothing was changed.",
        );
      }

      let removed: boolean;
      try {
        removed = await deps.tenants.removeMember({
          memberId: target.id,
          organizationId: caller.orgId,
          userId: target.userId,
          expectedRole: target.role,
          actorUserId: caller.userId,
          actorMembershipId: snapshot.membershipId,
          actorRoleSnapshot: snapshot.roleSnapshot,
        });
      } catch (error) {
        console.error("[members] remove_member failed:", safeDatabaseLogFields(error));
        return toolError(
          "Could not remove that member because the server is temporarily unavailable. Nothing was changed. Try again in a moment.",
        );
      }

      if (!removed) {
        return toolError(
          "The member was not removed. Your role or theirs may have changed, or they are the last owner or admin of the company. Refresh the member list and try again. Nothing was changed.",
        );
      }

      return {
        content: [
          {
            type: "text",
            text: `Removed ${formatMemberField(target.email, "(no email)")} (${formatMemberField(target.role, "unknown role")}) from your company.`,
          },
        ],
        structuredContent: {
          removed: {
            userId: target.userId,
            email: target.email,
            role: target.role,
          },
        },
      };
    },
  );

  return server;
}
