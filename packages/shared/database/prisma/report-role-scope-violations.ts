/**
 * Lists live role assignments whose scope breaks the persona-family rules.
 * READ-ONLY: it selects and prints; it never writes a row.
 *
 *   pnpm db:report:role-scopes
 *
 * ── The rules (packages/access-control/src/domain/persona-scope.ts) ─────────
 *
 *   brand_artist roles  → ORGANIZATION only, with an organization named
 *   end_user roles      → OWN only
 *   vendor roles        → OWN only
 *   HitBox staff        → anything (not reported)
 *
 * Assignment and invitation now enforce these. Rows written before that may
 * still break them:
 *
 *   - an artist/brand role at OWN, or at ORGANIZATION with no organization:
 *     its organization-scoped capabilities match nothing, so the holder sees an
 *     empty dashboard and no approvals;
 *   - an artist/brand, end-user or vendor role at GLOBAL: its permissions
 *     reach every organization on the platform.
 *
 * Each row is printed with user, role, scope and assignment id so it can be
 * reviewed and fixed by hand. For artists with no organization,
 * `pnpm db:repair:artist-orgs` already does the repair.
 *
 * The allowed scopes are repeated here rather than imported: this script runs
 * from the database package, which must not depend on access-control. Keep the
 * two in step.
 */
import { PrismaClient, RoleScopeType } from '@prisma/client';

const prisma = new PrismaClient();

const ALLOWED: Record<string, RoleScopeType[]> = {
    brand_artist: [RoleScopeType.ORGANIZATION],
    end_user: [RoleScopeType.OWN],
    vendor: [RoleScopeType.OWN],
};

interface Violation {
    assignmentId: string;
    userId: string;
    email: string;
    role: string;
    entityGroup: string;
    scopeType: RoleScopeType;
    organizationId: string | null;
    grantedAt: string;
    problem: string;
}

function problemFor(entityGroup: string, scopeType: RoleScopeType, scopeId: string | null): string | null {
    const allowed = ALLOWED[entityGroup];
    if (!allowed) return null;
    if (!allowed.includes(scopeType)) {
        return scopeType === RoleScopeType.GLOBAL
            ? `GLOBAL scope reaches every organization (allowed: ${allowed.join(', ')})`
            : `${scopeType} scope not allowed (allowed: ${allowed.join(', ')})`;
    }
    if (scopeType === RoleScopeType.ORGANIZATION && !scopeId) {
        return 'ORGANIZATION scope with no organization';
    }
    return null;
}

async function main() {
    const host = (() => {
        try {
            return new URL(process.env.DATABASE_URL ?? '').host || 'unknown';
        } catch {
            return 'unknown';
        }
    })();
    console.log(`Role scope report (read-only) — database host: ${host}\n`);

    const rows = await prisma.roleAssignment.findMany({
        where: {
            revokedAt: null,
            role: { entityGroup: { in: Object.keys(ALLOWED) } },
        },
        select: {
            id: true,
            userId: true,
            scopeType: true,
            scopeId: true,
            grantedAt: true,
            role: { select: { name: true, entityGroup: true } },
            user: { select: { email: true } },
        },
        orderBy: [{ grantedAt: 'asc' }],
    });

    const violations: Violation[] = [];
    for (const row of rows) {
        const problem = problemFor(row.role.entityGroup, row.scopeType, row.scopeId);
        if (!problem) continue;
        violations.push({
            assignmentId: row.id,
            userId: row.userId,
            email: row.user.email,
            role: row.role.name,
            entityGroup: row.role.entityGroup,
            scopeType: row.scopeType,
            organizationId: row.scopeId,
            grantedAt: row.grantedAt.toISOString(),
            problem,
        });
    }

    console.log(`Checked ${rows.length} live brand_artist / end_user / vendor assignments.`);
    if (violations.length === 0) {
        console.log('No assignments break the scope rules.');
        return;
    }

    console.log(`${violations.length} break the scope rules:\n`);
    console.table(
        violations.map((v) => ({
            assignmentId: v.assignmentId,
            user: `${v.email} (${v.userId})`,
            role: v.role,
            scope: v.organizationId ? `${v.scopeType} ${v.organizationId}` : v.scopeType,
            grantedAt: v.grantedAt,
            problem: v.problem,
        })),
    );
}

main()
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
