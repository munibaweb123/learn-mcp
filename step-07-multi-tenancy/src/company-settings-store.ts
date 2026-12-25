import type { TenantQueryClient } from "./db/client.ts";
import { companySettingsSchema, settingsPatch, type CompanySettings } from "./organization-settings.ts";
import { parseMembershipRoles } from "./tenant.ts";
import type { TenantRecord } from "./tenant-registry.ts";
import type { OrganizationSettingsActor, OrganizationSettingsWriteResult } from "./tenant-store.ts";

type Run = <T>(work: (client: TenantQueryClient) => Promise<T>, readOnly: boolean) => Promise<T>;
export type CompanySettingsStore = {
  get(orgId: string): Promise<CompanySettings | undefined>;
  update(orgId: string, values: Partial<CompanySettings>, actor: OrganizationSettingsActor):
    Promise<OrganizationSettingsWriteResult>;
};

const fields = 'currency, timezone, fiscal_year_start AS "fiscalYearStart", sales_threshold::numeric(18,2)::text AS "salesThreshold"';
export async function readCompanySettings(client: TenantQueryClient, orgId: string) {
  const { rows } = await client.query(
    `SELECT ${fields} FROM sales.company_settings WHERE org_id = $1`, [orgId]);
  return rows.length ? companySettingsSchema.parse(rows[0]) : undefined;
}

class AuthorizationLost extends Error {}

export function createCompanySettingsStore(
  db: D1Database, route: Pick<TenantRecord, "orgId" | "tier" | "databaseBinding">, run: Run,
): CompanySettingsStore {
  function checkRoute(orgId: string) {
    if (!orgId || orgId !== route.orgId) throw new Error("Settings route mismatch");
  }
  return {
    async get(orgId) {
      checkRoute(orgId);
      return run(client => readCompanySettings(client, orgId), true);
    },
    async update(orgId, values, actor) {
      checkRoute(orgId);
      const patch = settingsPatch.parse(values);
      if (!Object.values(patch).some(v => v !== undefined)) throw new Error("Empty settings");
      const roles = parseMembershipRoles(actor.roleSnapshot);
      if (!roles.some(r => r === "admin" || r === "owner") ||
          roles.some(r => !["admin", "member", "owner"].includes(r))) {
        return { ok: false, reason: "forbidden" };
      }
      async function authorize() {
        const match = await db.prepare(`
          SELECT 1 WHERE EXISTS (
            SELECT 1 FROM member m JOIN tenants t ON t.org_id = m.organizationId
            WHERE t.status = 'active' AND t.tier = ? AND t.database_binding = ?
              AND m.organizationId = ? AND m.id = ? AND m.userId = ? AND m.role = ?
          )`).bind(route.tier, route.databaseBinding, orgId, actor.membershipId,
            actor.userId, actor.roleSnapshot).first();
        if (!match) throw new AuthorizationLost();
      }
      try {
        await authorize();
        return await run<OrganizationSettingsWriteResult>(async client => {
          const { rows } = await client.query(`
            UPDATE sales.company_settings SET
              currency = COALESCE($2, currency), timezone = COALESCE($3, timezone),
              fiscal_year_start = COALESCE($4, fiscal_year_start),
              sales_threshold = COALESCE($5::numeric, sales_threshold)
            WHERE org_id = $1 RETURNING ${fields}`,
            [orgId, patch.currency ?? null, patch.timezone ?? null,
              patch.fiscalYearStart ?? null, patch.salesThreshold ?? null]);
          if (!rows.length) return { ok: false, reason: "not-found" };
          const settings = companySettingsSchema.parse(rows[0]);
          // D1 and Neon cannot commit atomically. Minimize the remaining window.
          await authorize();
          return { ok: true, settings };
        }, false);
      } catch (error) {
        if (error instanceof AuthorizationLost) return { ok: false, reason: "forbidden" };
        throw error;
      }
    },
  };
}
