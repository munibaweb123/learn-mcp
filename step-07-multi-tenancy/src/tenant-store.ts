/**
 * Every D1 read and write about companies and memberships lives here.
 *
 * A membership is one row in `member` that links a user to an organization.
 * The rest of the server asks this store instead of writing SQL itself, so the
 * rules that keep companies apart have one home (see AGENTS.md,
 * "Multi-tenancy").
 *
 * The `member` table has no unique constraint on (organizationId, userId), so
 * a race could leave two rows for the same pair. Nothing here merges them:
 * a caller that finds more than one must fail closed (see `mcp-auth.ts`).
 */

import {
  DEFAULT_ORGANIZATION_CURRENCY,
  DEFAULT_ORGANIZATION_TIMEZONE,
} from "./organization-settings";

export type Membership = {
  id: string;
  organizationId: string;
  role: string;
};

/** The per-company settings the sales tools need. */
export type OrganizationSettings = {
  currency: string;
  timezone: string;
};

/** A partial settings change. Validation happens before the store is called. */
export type OrganizationSettingsUpdate = {
  currency?: string;
  timezone?: string;
};

/** The safe, public part of a member's profile that an admin may see. */
export type OrganizationMember = {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string;
};

export type PersonalCompanyResult =
  | { ok: true; organizationId: string }
  | { ok: false; reason: "missing" | "ambiguous" | "unavailable" };

const FIND_MEMBERSHIPS = `
  SELECT "id", "organizationId", "role"
  FROM "member"
  WHERE "userId" = ? AND "organizationId" = ?
  ORDER BY "createdAt" ASC, "id" ASC
`;

const LIST_MEMBERSHIPS = `
  SELECT m."id" AS "id", m."organizationId" AS "organizationId", m."role" AS "role"
  FROM "member" m
  JOIN "organization" o ON o."id" = m."organizationId"
  WHERE m."userId" = ?
  ORDER BY m."createdAt" ASC, m."id" ASC
`;

// Only the public profile fields an admin needs. Never join `account`,
// `session` or any OAuth table: those hold passwords and tokens.
const LIST_ORGANIZATION_MEMBERS = `
  SELECT
    m."userId" AS "userId",
    u."name" AS "name",
    u."email" AS "email",
    m."role" AS "role",
    m."createdAt" AS "joinedAt"
  FROM "member" m
  JOIN "user" u ON u."id" = m."userId"
  WHERE m."organizationId" = ?
  ORDER BY m."createdAt" ASC, m."id" ASC
`;

const FIRST_ORGANIZATION = `
  SELECT "organizationId"
  FROM "member"
  WHERE "userId" = ?
  ORDER BY "createdAt" ASC, "id" ASC
  LIMIT 1
`;

/**
 * Both inserts are conditional, so a retry after a partial failure does nothing
 * instead of creating a second company or membership. The organization slug is
 * stable per user, and the partial unique index on personalOwnerId backs up the
 * `NOT EXISTS` check.
 */
const INSERT_PERSONAL_ORGANIZATION = `
  INSERT INTO "organization" ("id", "name", "slug", "createdAt", "isPersonal", "personalOwnerId", "currency", "timezone")
  SELECT ?, ?, ?, ?, 1, ?, ?, ?
  WHERE NOT EXISTS (
    SELECT 1 FROM "organization" WHERE "isPersonal" = 1 AND "personalOwnerId" = ?
  )
  AND NOT EXISTS (
    SELECT 1 FROM "organization" WHERE "slug" = ?
  )
`;

const ORGANIZATION_SETTINGS = `
  SELECT "currency", "timezone"
  FROM "organization"
  WHERE "id" = ?
`;

const INSERT_PERSONAL_MEMBERSHIP = `
  INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
  SELECT ?, o."id", ?, 'admin', ?
  FROM "organization" o
  WHERE o."isPersonal" = 1 AND o."personalOwnerId" = ?
  AND NOT EXISTS (
    SELECT 1 FROM "member" m WHERE m."organizationId" = o."id" AND m."userId" = ?
  )
`;

/** Reads back the end state, so success means both rows were really confirmed. */
const READ_PERSONAL_STATE = `
  SELECT
    (SELECT COUNT(*) FROM "organization" WHERE "isPersonal" = 1 AND "personalOwnerId" = ?) AS "organizationCount",
    (SELECT COUNT(*) FROM "member" m
      JOIN "organization" o ON o."id" = m."organizationId"
      WHERE o."isPersonal" = 1 AND o."personalOwnerId" = ? AND m."userId" = ?) AS "membershipCount",
    (SELECT o."id" FROM "organization" o
      WHERE o."isPersonal" = 1 AND o."personalOwnerId" = ? LIMIT 1) AS "organizationId"
`;

type PersonalStateRow = {
  organizationCount: number;
  membershipCount: number;
  organizationId: string | null;
};

export type TenantStore = {
  /** Every membership of one user, oldest first. */
  listMemberships(userId: string): Promise<Membership[]>;
  /**
   * Everyone in one company, one entry per person. The company must come from
   * verified authentication. If a person has duplicate membership rows, their
   * roles are combined instead of returning the same person twice.
   */
  listOrganizationMembers(organizationId: string): Promise<OrganizationMember[]>;
  /** Every membership row for one user and company. More than one is a fault. */
  findMemberships(userId: string, organizationId: string): Promise<Membership[]>;
  /** The user's first company, or undefined when they have none. */
  firstOrganizationId(userId: string): Promise<string | undefined>;
  /** Currency and time zone for one company, or undefined when it does not exist. */
  getOrganizationSettings(
    organizationId: string,
  ): Promise<OrganizationSettings | undefined>;
  /**
   * Saves the supplied display settings for exactly one company and returns
   * what is now stored, or undefined when that company does not exist.
   */
  updateOrganizationSettings(
    organizationId: string,
    values: OrganizationSettingsUpdate,
  ): Promise<OrganizationSettings | undefined>;
  /**
   * Creates the user's personal company and admin membership if they are
   * missing, then reads both back. It reports success only when exactly one
   * organization and exactly one membership exist, so an OAuth flow can refuse
   * to issue a company claim it cannot back with a real membership.
   */
  ensurePersonalCompany(userId: string, userName: string): Promise<PersonalCompanyResult>;
};

export function createTenantStore(db: D1Database): TenantStore {
  return {
    async listMemberships(userId) {
      const result = await db.prepare(LIST_MEMBERSHIPS).bind(userId).all<Membership>();
      return result.results;
    },

    async listOrganizationMembers(organizationId) {
      const result = await db
        .prepare(LIST_ORGANIZATION_MEMBERS)
        .bind(organizationId)
        .all<OrganizationMember>();

      // `member` has no unique (organizationId, userId) constraint, so a race
      // can leave two rows for one person. Return one entry per user, with every
      // role that person really has, and the earliest join date. Never pick one
      // row silently: that could hide an admin or a member role.
      const byUser = new Map<
        string,
        { member: OrganizationMember; roles: Set<string> }
      >();

      for (const row of result.results) {
        const roles = row.role
          .split(",")
          .map((role) => role.trim())
          .filter(Boolean);
        const existing = byUser.get(row.userId);

        if (!existing) {
          byUser.set(row.userId, { member: { ...row }, roles: new Set(roles) });
          continue;
        }

        for (const role of roles) existing.roles.add(role);
        if (row.joinedAt < existing.member.joinedAt) {
          existing.member.joinedAt = row.joinedAt;
        }
      }

      return [...byUser.values()]
        .map(({ member, roles }) => ({
          ...member,
          role: [...roles].sort().join(","),
        }))
        .sort(
          (a, b) =>
            a.joinedAt.localeCompare(b.joinedAt) || a.userId.localeCompare(b.userId),
        );
    },

    async findMemberships(userId, organizationId) {
      const result = await db
        .prepare(FIND_MEMBERSHIPS)
        .bind(userId, organizationId)
        .all<Membership>();
      return result.results;
    },

    async firstOrganizationId(userId) {
      const row = await db
        .prepare(FIRST_ORGANIZATION)
        .bind(userId)
        .first<{ organizationId: string }>();
      return row?.organizationId;
    },

    async getOrganizationSettings(organizationId) {
      const row = await db
        .prepare(ORGANIZATION_SETTINGS)
        .bind(organizationId)
        .first<OrganizationSettings>();
      return row ?? undefined;
    },

    async updateOrganizationSettings(organizationId, values) {
      // Column names come from this fixed list, never from the caller; the
      // values are bound as parameters.
      const assignments: string[] = [];
      const parameters: string[] = [];
      for (const column of ["currency", "timezone"] as const) {
        const value = values[column];
        if (value === undefined) continue;
        assignments.push(`"${column}" = ?`);
        parameters.push(value);
      }

      if (assignments.length === 0) return undefined;

      const result = await db
        .prepare(
          `UPDATE "organization" SET ${assignments.join(", ")} WHERE "id" = ?`,
        )
        .bind(...parameters, organizationId)
        .run();

      // No matching row: report it as missing instead of pretending to save.
      if (result.meta.changes === 0) return undefined;

      const row = await db
        .prepare(ORGANIZATION_SETTINGS)
        .bind(organizationId)
        .first<OrganizationSettings>();
      return row ?? undefined;
    },

    async ensurePersonalCompany(userId, userName) {
      const now = new Date().toISOString();
      const slug = `personal-${userId}`;
      const name = `${userName.trim() || "Personal"} company`;

      try {
        await db.batch([
          db
            .prepare(INSERT_PERSONAL_ORGANIZATION)
            .bind(
              crypto.randomUUID(),
              name,
              slug,
              now,
              userId,
              DEFAULT_ORGANIZATION_CURRENCY,
              DEFAULT_ORGANIZATION_TIMEZONE,
              userId,
              slug,
            ),
          db
            .prepare(INSERT_PERSONAL_MEMBERSHIP)
            .bind(crypto.randomUUID(), userId, now, userId, userId),
        ]);
      } catch (error) {
        console.error("[tenants] could not create the personal company:", error);
        return { ok: false, reason: "unavailable" };
      }

      const state = await db
        .prepare(READ_PERSONAL_STATE)
        .bind(userId, userId, userId, userId)
        .first<PersonalStateRow>();

      if (!state?.organizationId) return { ok: false, reason: "missing" };
      if (state.organizationCount !== 1 || state.membershipCount !== 1) {
        return { ok: false, reason: "ambiguous" };
      }

      return { ok: true, organizationId: state.organizationId };
    },
  };
}
