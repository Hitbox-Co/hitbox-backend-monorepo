-- HITBOX_CONTENT_MANAGER reads drops masked: `drop:read:masked` replaces
-- `drop:read:global` (docs/authorization/masked-drop-read.md).
--
-- Data only, and idempotent. Role assignments point at the role, so moving the
-- role's grant moves every existing content-manager assignment with it — no
-- RoleAssignment row changes. `pnpm db:seed:authz` reaches the same end state
-- from the code catalog; this migration makes the change land with the deploy
-- even where the seeder is not run. On a fresh database (no roles yet) every
-- statement below is a no-op apart from the permission row.

-- 1. The new catalog permission. publicCode is left NULL, as for any row not
--    written through the Prisma client extension.
INSERT INTO "Permission" ("id", "resource", "action", "scope", "key", "domain", "description", "isActive", "createdAt")
VALUES (
    gen_random_uuid(),
    'DROP',
    'READ',
    'MASKED',
    'drop:read:masked',
    'BUSINESS',
    'View any drop''s catalog record and content, without sales, stock, supplier or pricing data.',
    true,
    NOW()
)
ON CONFLICT ("key") DO NOTHING;

-- 2. Grant it to the system content-manager role.
INSERT INTO "RolePermission" ("id", "roleId", "permissionId", "fieldAllowlist", "isInferred", "requiresReason", "createdAt")
SELECT gen_random_uuid(), r."id", p."id", ARRAY[]::TEXT[], false, false, NOW()
FROM "Role" r
JOIN "Permission" p ON p."key" = 'drop:read:masked'
WHERE r."name" = 'HITBOX_CONTENT_MANAGER' AND r."isSystem" = true
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- 3. Take the unmasked read away from that role only. Other roles holding
--    drop:read:global, including operator-defined ones, are untouched.
DELETE FROM "RolePermission" rp
USING "Role" r, "Permission" p
WHERE rp."roleId" = r."id"
  AND rp."permissionId" = p."id"
  AND r."name" = 'HITBOX_CONTENT_MANAGER'
  AND r."isSystem" = true
  AND p."key" = 'drop:read:global';
