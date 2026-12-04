/**
 * RBAC catalog (NIST Core RBAC: users ↔ roles ↔ permissions).
 *
 * This file is the single source of truth for which roles exist and which
 * permissions each role carries. `ensureRbacCatalog()` upserts it into the
 * Role / Permission / RolePermission collections, so the database always
 * mirrors the code and a deploy never needs a hand-run seed to stay correct.
 *
 * Permission codes are `<resource>:<action>`.
 */

export const ROLE_CODES = ['student', 'teacher', 'parent', 'admin']

export const ROLES = [
  { code: 'student', name: 'Student', description: 'Learner who writes essays and practises vocabulary' },
  { code: 'teacher', name: 'Teacher', description: 'Runs classes, assignments and grading' },
  { code: 'parent', name: 'Parent', description: 'Follows the progress of linked students' },
  { code: 'admin', name: 'Administrator', description: 'Operates the platform' },
]

export const PERMISSIONS = [
  { code: 'essay:write', description: 'Create, edit and submit own essays' },
  { code: 'essay:read_own', description: 'Read own essays and their analysis' },
  { code: 'vocab:practice', description: 'Use vocabulary, SRS and learning sessions' },
  { code: 'class:join', description: 'Request to join a class by code' },
  { code: 'class:manage', description: 'Create classes and manage their members' },
  { code: 'assignment:manage', description: 'Create and close assignments for own classes' },
  { code: 'essay:grade', description: 'Review and grade essays of own class members' },
  { code: 'class_analytics:read', description: 'Read analytics of own classes' },
  { code: 'child:monitor', description: 'Read progress of linked students' },
  { code: 'payment:purchase', description: 'Buy a subscription plan' },
  { code: 'user:manage', description: 'Approve, suspend and change roles of users' },
  { code: 'class:administer', description: 'Archive, restore and reassign any class' },
  { code: 'ai:configure', description: 'Manage AI providers, models and prompts' },
  { code: 'plan:manage', description: 'Manage subscription plans and quotas' },
  { code: 'audit:read', description: 'Read audit logs and system reports' },
  { code: 'guardian:manage', description: 'Issue parent link codes and remove own guardians' },
  { code: 'prompt:manage', description: 'Create, test and activate own AI prompts' },
  { code: 'sponsorship:read', description: 'Read own student sponsorship quota' },
  { code: 'content:manage', description: 'Manage learning sets and the global vocabulary' },
  { code: 'system:configure', description: 'Change system configuration and release locks' },
  { code: 'announcement:manage', description: 'Publish and edit system announcements' },
  { code: 'support:chat', description: 'List and answer every support chat room' },
]

export const ROLE_PERMISSIONS = {
  student: ['essay:write', 'essay:read_own', 'vocab:practice', 'class:join', 'guardian:manage', 'payment:purchase'],
  teacher: [
    'class:manage', 'assignment:manage', 'essay:grade', 'class_analytics:read',
    'prompt:manage', 'sponsorship:read', 'payment:purchase',
  ],
  parent: ['child:monitor', 'payment:purchase'],
  admin: [
    'user:manage', 'class:administer', 'ai:configure', 'plan:manage', 'audit:read',
    'content:manage', 'system:configure', 'announcement:manage', 'support:chat',
  ],
}

const permissionCodes = new Set(PERMISSIONS.map(p => p.code))
for (const [role, codes] of Object.entries(ROLE_PERMISSIONS)) {
  if (!ROLE_CODES.includes(role)) throw new Error(`RBAC catalog: unknown role ${role}`)
  for (const code of codes) {
    if (!permissionCodes.has(code)) throw new Error(`RBAC catalog: role ${role} references unknown permission ${code}`)
  }
}

/** Permissions a role carries according to the catalog (empty for unknown roles). */
export const catalogPermissionsFor = (roleCode) => ROLE_PERMISSIONS[roleCode] || []
