import { APIError } from "better-auth/api";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { accessibleCompanies } from "./server";
import { resolveTenantContext } from "./tenant";
import { createTenantStore } from "./tenant-store";
import { fingerprintOAuthAuthorizationQuery } from "./oauth-query-fingerprint";
import {
  createPendingOAuthOrgSelection, findPendingOAuthOrgSelection, consumePendingOAuthOrgSelection,
} from "./oauth-org-selection-store";

type Principal = { user: { id: string }; session: { id: string } };
const now = () => Math.floor(Date.now() / 1000);

function refuse(): never {
  throw new APIError("FORBIDDEN", { message: "Company authorization unavailable. Reconnect to start again." });
}

export async function requireEligible(db: D1Database, userId: string, orgId: string) {
  const resolution = await resolveTenantContext({
    db, identity: { userId, orgId }, memberships: createTenantStore(db),
  });
  if (!resolution.ok) refuse();
  return resolution.context;
}

// One instance per Worker request. Better Auth can ask for the reference
// twice in the same consent POST. Never store this state on a shared session.
export class CompanyFlow {
  private principal?: { userId: string; sessionId: string };
  private selected?: string;
  constructor(private db: D1Database, readonly phase: "authorize" | "picker" | "consent") {}

  bind({ user, session }: Principal) {
    if (this.principal && (this.principal.userId !== user.id || this.principal.sessionId !== session.id)) refuse();
    this.principal = { userId: user.id, sessionId: session.id };
    return this.principal;
  }

  async choices() {
    const { userId } = this.principal ?? refuse();
    return accessibleCompanies(await createTenantStore(this.db).listCompanies(userId), "");
  }

  async redirect(input: Principal & { isContinuation: boolean }) {
    this.bind(input);
    if (input.isContinuation) {
      if (this.phase !== "picker") refuse();
      await this.reference(input);
      return false;
    }
    if (this.phase !== "authorize") refuse();
    const companies = await this.choices();
    if (!companies.length) refuse();
    if (companies.length > 1) return true;
    this.selected = companies[0].orgId;
    await this.reference(input);
    return false;
  }

  async reference(input: Principal) {
    const { userId } = this.bind(input);
    const orgId = this.selected ?? refuse();
    await requireEligible(this.db, userId, orgId);
    return orgId;
  }

  // The provider signs ba_pl on consent, but not on its post_login page.
  // Bind that redirect to the exact session before giving it to the browser.
  pickerMessage(query: string) {
    const { userId, sessionId } = this.principal ?? refuse();
    return new TextEncoder().encode(JSON.stringify(["picker-v1", userId, sessionId, query]));
  }

  async key(query: string, secret: string, consent: boolean) {
    const principal = this.principal ?? refuse();
    if (!await verifyOAuthQueryParams(query, secret)) refuse();
    const params = new URLSearchParams(query);
    if (consent ? params.getAll("ba_pl").length !== 1 ||
      params.get("ba_pl") !== principal.sessionId ||
      !params.getAll("ba_param").includes("ba_pl") : params.has("ba_pl")) refuse();
    const clientId = params.get("client_id") ?? refuse();
    // Includes resource, scopes, state, PKCE and redirect URI. Excludes only
    // the transport signature fields Better Auth reissues for consent.
    const flowHash = await fingerprintOAuthAuthorizationQuery(params);
    return { ...principal, clientId, flowHash };
  }

  async save(query: string, secret: string, organizationId = this.selected) {
    if (!organizationId) refuse();
    const key = await this.key(query, secret, this.phase === "authorize");
    await requireEligible(this.db, key.userId, organizationId);
    const createdAt = now();
    const expiresAt = Math.min(createdAt + 600, Number(new URLSearchParams(query).get("exp")));
    const result = await createPendingOAuthOrgSelection(this.db, {
      ...key, organizationId, createdAt, expiresAt,
    });
    if (!result.ok) refuse();
    this.selected = organizationId;
  }

  async resume(query: string, secret: string, consent: boolean, consume: boolean) {
    const key = await this.key(query, secret, consent);
    const row = await findPendingOAuthOrgSelection(this.db, { ...key, now: now() });
    if (!row.ok || (this.selected && row.organizationId !== this.selected)) refuse();
    const { organizationId } = row;
    await requireEligible(this.db, key.userId, organizationId);
    if (consume && !(await consumePendingOAuthOrgSelection(this.db,
      { ...key, organizationId, now: now() })).ok) refuse();
    this.selected = organizationId;
    return organizationId;
  }
}
