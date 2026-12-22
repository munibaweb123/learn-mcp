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
import type { TenantStatus } from "./tenant-registry";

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

/**
 * The membership row captured when the request was authorized. Every value
 * comes from the trusted request context, never from tool input.
 */
export type OrganizationSettingsActor = {
  userId: string;
  membershipId: string;
  roleSnapshot: string;
};

/**
 * The outcome of a settings write. `not-found` and `forbidden` are deliberately
 * separate: stale authorization must never be reported as a missing company.
 */
export type OrganizationSettingsWriteResult =
  | { ok: true; settings: OrganizationSettings }
  | { ok: false; reason: "not-found" | "forbidden" };

/**
 * One company the caller has a membership in, as the stored rows describe it.
 *
 * This is a fact, not a permission decision: `server.ts` checks the roles and
 * the registry status before it offers the company to the user.
 */
export type CompanyMembership = {
  organizationId: string;
  name: string;
  /** Every role from this user's member rows for the company, unique and sorted. */
  role: string;
  /** How many member rows this user has for the company. More than one is a fault. */
  membershipCount: number;
  /** Registry status, or null when the company has no registry row. */
  status: TenantStatus | null;
};

/** The safe, public part of a member's profile that an admin may see. */
export type OrganizationMember = {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string;
};

/**
 * One member row that a removal may target, with only public fields.
 *
 * More than one row for the same user in one company is a duplicate, and the
 * caller must refuse it rather than delete one and leave the other.
 */
export type MemberRemovalTarget = {
  id: string;
  userId: string;
  email: string;
  role: string;
};

/**
 * Input to the conditional removal. Every value comes from verified
 * authentication or from the validated target row, never from tool input
 * beyond the target's user ID.
 */
export type MemberRemoval = {
  memberId: string;
  organizationId: string;
  userId: string;
  /** The target row's exact stored role, so a concurrent role change fails the delete. */
  expectedRole: string;
  actorUserId: string;
  /** The actor membership row captured at authorization. */
  actorMembershipId: string;
  /** That row's raw role value, unchanged. */
  actorRoleSnapshot: string;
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

// The caller's own rows only: `m."userId"` is bound from verified
// authentication, never from tool input. The registry is joined only to read
// the company's status; a company without a row still appears, with null.
const LIST_COMPANIES = `
  SELECT
    m."organizationId" AS "organizationId",
    o."name" AS "name",
    m."role" AS "role",
    m."createdAt" AS "joinedAt",
    t."status" AS "status"
  FROM "member" m
  JOIN "organization" o ON o."id" = m."organizationId"
  LEFT JOIN "tenants" t ON t."org_id" = m."organizationId"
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

// Scoped by the verified organization and the requested user, so a member ID
// from another company can never be found.
const FIND_MEMBER_ROWS = `
  SELECT
    m."id" AS "id",
    m."userId" AS "userId",
    u."email" AS "email",
    m."role" AS "role"
  FROM "member" m
  JOIN "user" u ON u."id" = m."userId"
  WHERE m."organizationId" = ? AND m."userId" = ?
  ORDER BY m."createdAt" ASC, m."id" ASC
`;

/**
 * One conditional DELETE, so the checks and the removal cannot be separated.
 *
 * It deletes only when all of these still hold at delete time:
 * - the row is the exact target row (id, company, user and its unchanged role);
 * - the target is not the actor;
 * - the actor still has a member row in this company as owner or admin;
 * - if the target is an owner, the actor is an owner and another owner remains;
 * - if the target is an admin, another admin remains.
 *
 * SQLite executes one statement atomically, and D1 sends writes to one primary
 * database where they are serialized. A second removal therefore runs after
 * this one, sees the new counts and is refused if it would remove the last
 * owner or admin. This is statement-level atomicity, not a multi-statement
 * transaction.
 */
const REMOVE_MEMBER = `
  DELETE FROM "member"
  WHERE "id" = ?
    AND "organizationId" = ?
    AND "userId" = ?
    AND "userId" <> ?
    AND "role" = ?
    AND EXISTS (
      SELECT 1 FROM "member" AS "actor"
      WHERE "actor"."id" = ?
        AND "actor"."organizationId" = "member"."organizationId"
        AND "actor"."userId" = ?
        AND "actor"."role" = ?
    )
    AND EXISTS (
      SELECT 1 FROM "tenants" AS "tenant"
      WHERE "tenant"."org_id" = "member"."organizationId"
        AND "tenant"."status" = 'active'
    )
    AND (
      instr(',' || replace("member"."role", ' ', '') || ',', ',owner,') = 0
      OR (
        EXISTS (
          SELECT 1 FROM "member" AS "owner_actor"
          WHERE "owner_actor"."organizationId" = "member"."organizationId"
            AND "owner_actor"."userId" = ?
            AND instr(',' || replace("owner_actor"."role", ' ', '') || ',', ',owner,') > 0
        )
        AND (
          SELECT COUNT(*) FROM "member" AS "owner_peer"
          WHERE "owner_peer"."organizationId" = "member"."organizationId"
            AND instr(',' || replace("owner_peer"."role", ' ', '') || ',', ',owner,') > 0
        ) > 1
      )
    )
    AND (
      instr(',' || replace("member"."role", ' ', '') || ',', ',admin,') = 0
      OR (
        SELECT COUNT(*) FROM "member" AS "admin_peer"
        WHERE "admin_peer"."organizationId" = "member"."organizationId"
          AND instr(',' || replace("admin_peer"."role", ' ', '') || ',', ',admin,') > 0
      ) > 1
    )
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
   * Every company the user has a membership in, one entry per company, with
   * the registry status. Scoped only by the user ID from verified
   * authentication. The caller decides which entries are usable.
   */
  listCompanies(userId: string): Promise<CompanyMembership[]>;
  /**
   * Everyone in one company, one entry per person. The company must come from
   * verified authentication. If a person has duplicate membership rows, their
   * roles are combined instead of returning the same person twice.
   */
  listOrganizationMembers(organizationId: string): Promise<OrganizationMember[]>;
  /**
   * Every member row for one user inside one verified company. Empty means no
   * such member; more than one row is a duplicate the caller must refuse.
   */
  findMemberRows(
    organizationId: string,
    userId: string,
  ): Promise<MemberRemovalTarget[]>;
  /**
   * Deletes exactly one member row if, at that moment, the actor is still an
   * owner or admin of the company, the target is not an owner unless the actor
   * is one, and the target is not the last owner or admin. Returns true only
   * when one row was deleted.
   */
  removeMember(input: MemberRemoval): Promise<boolean>;
  /** Every membership row for one user and company. More than one is a fault. */
  findMemberships(userId: string, organizationId: string): Promise<Membership[]>;
  /** The user's first company, or undefined when they have none. */
  firstOrganizationId(userId: string): Promise<string | undefined>;
  /** Currency and time zone for one company, or undefined when it does not exist. */
  getOrganizationSettings(
    organizationId: string,
  ): Promise<OrganizationSettings | undefined>;
  /**
   * Saves the supplied display settings for exactly one company and returns the
   * stored result. The write succeeds only while the captured membership row
   * still exists with the same organization, user and raw role, and the
   * organization is still active in the registry; otherwise it reports
   * `forbidden`. A company that does not exist reports `not-found`.
   */
  updateOrganizationSettings(
    organizationId: string,
    values: OrganizationSettingsUpdate,
    actor: OrganizationSettingsActor,
  ): Promise<OrganizationSettingsWriteResult>;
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

    async listCompanies(userId) {
      const result = await db.prepare(LIST_COMPANIES).bind(userId).all<{
        organizationId: string;
        name: string;
        role: string;
        joinedAt: string;
        status: TenantStatus | null;
      }>();

      // `member` has no unique (organizationId, userId) constraint, so a race
      // can leave two rows for one company. Return one entry per company with
      // every role and the row count, so the caller can refuse an ambiguous
      // membership instead of silently picking one of its roles.
      const byOrganization = new Map<
        string,
        { company: CompanyMembership; roles: Set<string> }
      >();

      for (const row of result.results) {
        const roles = row.role
          .split(",")
          .map((role) => role.trim())
          .filter(Boolean);
        const existing = byOrganization.get(row.organizationId);

        if (!existing) {
          byOrganization.set(row.organizationId, {
            company: {
              organizationId: row.organizationId,
              name: row.name,
              role: "",
              membershipCount: 1,
              status: row.status,
            },
            roles: new Set(roles),
          });
          continue;
        }

        existing.company.membershipCount += 1;
        for (const role of roles) existing.roles.add(role);
      }

      return [...byOrganization.values()].map(({ company, roles }) => ({
        ...company,
        role: [...roles].sort().join(","),
      }));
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

    async findMemberRows(organizationId, userId) {
      const result = await db
        .prepare(FIND_MEMBER_ROWS)
        .bind(organizationId, userId)
        .all<MemberRemovalTarget>();
      return result.results;
    },

    async removeMember(input) {
      const result = await db
        .prepare(REMOVE_MEMBER)
        .bind(
          input.memberId,
          input.organizationId,
          input.userId,
          input.actorUserId,
          input.expectedRole,
          input.actorMembershipId,
          input.actorUserId,
          input.actorRoleSnapshot,
          input.actorUserId,
        )
        .run();

      // The id is a primary key, so a successful conditional delete changes
      // exactly one row. Anything else means a condition failed (or the row
      // changed): report failure, never success.
      return result.meta.changes === 1;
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

    async updateOrganizationSettings(organizationId, values, actor) {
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

      if (assignments.length === 0) {
        return { ok: false, reason: "not-found" };
      }

      // One statement, so the authorization decision cannot be separated from
      // the write. The membership row must be the exact one captured at the
      // gate: same id, organization, user and raw role. A role change, a
      // removed row or an inactive tenant affects zero rows. No role parsing
      // happens here.
      const result = await db
        .prepare(
          `UPDATE "organization" AS o
           SET ${assignments.join(", ")}
           WHERE o."id" = ?
             AND EXISTS (
               SELECT 1 FROM "member" AS actor
               WHERE actor."id" = ?
                 AND actor."organizationId" = o."id"
                 AND actor."userId" = ?
                 AND actor."role" = ?
             )
             AND EXISTS (
               SELECT 1 FROM "tenants" AS t
               WHERE t."org_id" = o."id" AND t."status" = 'active'
             )`,
        )
        .bind(
          ...parameters,
          organizationId,
          actor.membershipId,
          actor.userId,
          actor.roleSnapshot,
        )
        .run();

      if (result.meta.changes === 0) {
        // Classify only for the message. The write itself already failed as a
        // whole, so this read cannot grant anything.
        const existing = await db
          .prepare(ORGANIZATION_SETTINGS)
          .bind(organizationId)
          .first<OrganizationSettings>();
        return existing
          ? { ok: false, reason: "forbidden" }
          : { ok: false, reason: "not-found" };
      }

      const row = await db
        .prepare(ORGANIZATION_SETTINGS)
        .bind(organizationId)
        .first<OrganizationSettings>();
      return row
        ? { ok: true, settings: row }
        : { ok: false, reason: "not-found" };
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
