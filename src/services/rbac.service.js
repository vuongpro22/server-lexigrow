import mongoose from 'mongoose'
import Role from '../models/Role.js'
import Permission from '../models/Permission.js'
import RolePermission from '../models/RolePermission.js'
import UserRole from '../models/UserRole.js'
import { PERMISSIONS, ROLES, ROLE_CODES, ROLE_PERMISSIONS, catalogPermissionsFor } from '../config/rbac.js'

const isModelConnectedOrMocked = (method) =>
  mongoose.connection.readyState === 1 || typeof method?.mock === 'object'

const assertKnownRole = (roleCode) => {
  if (!ROLE_CODES.includes(roleCode)) {
    throw new Error(`Unknown role: ${roleCode}`)
  }
}

/**
 * Upsert the catalog in src/config/rbac.js into Role, Permission and
 * RolePermission. Safe to run on every boot and from the migration script:
 * re-running changes nothing, and a permission removed from a role in the
 * catalog is removed from the database too.
 */
export async function ensureRbacCatalog() {
  await Role.bulkWrite(ROLES.map(({ code, name, description }) => ({
    updateOne: { filter: { code }, update: { $set: { name, description } }, upsert: true },
  })))
  await Permission.bulkWrite(PERMISSIONS.map(({ code, description }) => ({
    updateOne: { filter: { code }, update: { $set: { description } }, upsert: true },
  })))

  const [roles, permissions] = await Promise.all([
    Role.find({ code: { $in: ROLE_CODES } }).select('_id code').lean(),
    Permission.find({ code: { $in: PERMISSIONS.map(p => p.code) } }).select('_id code').lean(),
  ])
  const roleId = new Map(roles.map(r => [r.code, r._id]))
  const permissionId = new Map(permissions.map(p => [p.code, p._id]))

  const wanted = Object.entries(ROLE_PERMISSIONS).flatMap(([role, codes]) => codes.map(code => ({
    role: roleId.get(role), permission: permissionId.get(code),
  })))
  if (wanted.length) {
    await RolePermission.bulkWrite(wanted.map(pair => ({
      updateOne: { filter: pair, update: { $setOnInsert: pair }, upsert: true },
    })))
  }

  // Drop pairs the catalog no longer grants, one role at a time.
  let removed = 0
  for (const [role, codes] of Object.entries(ROLE_PERMISSIONS)) {
    const keep = codes.map(code => permissionId.get(code))
    const result = await RolePermission.deleteMany({ role: roleId.get(role), permission: { $nin: keep } })
    removed += result?.deletedCount || 0
  }

  return { roles: roles.length, permissions: permissions.length, assignments: wanted.length, removed }
}

async function roleIdFor(roleCode) {
  assertKnownRole(roleCode)
  const meta = ROLES.find(r => r.code === roleCode)
  const role = await Role.findOneAndUpdate(
    { code: roleCode },
    { $setOnInsert: { code: roleCode, name: meta.name, description: meta.description } },
    { upsert: true, returnDocument: 'after', projection: { _id: 1 } },
  )
  return role._id
}

/**
 * Store the user's primary role as their single `primary` UserRole row.
 * Called from the User post-save hook whenever the `role` virtual was set
 * (registration, admin role change, seeds); UserRole is the only storage.
 */
export async function syncPrimaryRole(userId, roleCode) {
  const roleId = await roleIdFor(roleCode)
  await UserRole.updateOne(
    { user: userId, role: roleId },
    { $set: { source: 'primary' }, $setOnInsert: { user: userId, role: roleId, assignedAt: new Date() } },
    { upsert: true },
  )
  await UserRole.deleteMany({ user: userId, source: 'primary', role: { $ne: roleId } })
  return roleId
}

/**
 * Primary role code per user, read from UserRole (the single source of truth).
 * Returns Map<String(userId), roleCode>; users with no primary row are absent.
 */
export async function primaryRoleCodesFor(userIds) {
  const ids = [...new Set((userIds || []).filter(id => id && mongoose.isValidObjectId(id)).map(String))]
  if (!ids.length || !isModelConnectedOrMocked(UserRole.aggregate)) return new Map()
  // One round-trip: this runs for every user read, including `protect` on each request.
  const rows = await UserRole.aggregate([
    { $match: { user: { $in: ids.map(id => new mongoose.Types.ObjectId(id)) }, source: 'primary' } },
    { $lookup: { from: Role.collection.name, localField: 'role', foreignField: '_id', as: 'role' } },
    { $project: { _id: 0, user: 1, code: { $first: '$role.code' } } },
  ])
  return new Map((rows || []).filter(row => row.code).map(row => [String(row.user), row.code]))
}

/** Ids of users whose primary role is one of `roleCodes`. */
export async function userIdsWithPrimaryRole(roleCodes) {
  const codes = [...new Set((roleCodes || []).filter(Boolean))]
  if (!codes.length || !isModelConnectedOrMocked(Role.find)) return []
  const roles = await Role.find({ code: { $in: codes } }).select('_id').lean()
  if (!roles?.length) return []
  return UserRole.distinct('user', { source: 'primary', role: { $in: roles.map(r => r._id) } })
}

/** Ids of users holding an extra `grant` row for any of `roleCodes`. */
export async function userIdsWithGrantedRole(roleCodes) {
  const codes = [...new Set((roleCodes || []).filter(Boolean))]
  if (!codes.length || !isModelConnectedOrMocked(Role.find) || !isModelConnectedOrMocked(UserRole.distinct)) return []
  const roles = await Role.find({ code: { $in: codes } }).select('_id').lean()
  if (!roles?.length) return []
  return UserRole.distinct('user', { source: 'grant', role: { $in: roles.map(r => r._id) } })
}

/**
 * Granted (secondary) role codes per user, batch-loaded in a single query.
 * Returns Map<String(userId), string[]>.
 */
export async function grantedRoleCodesFor(userIds) {
  const ids = [...new Set((userIds || []).filter(id => id && mongoose.isValidObjectId(id)).map(String))]
  const result = new Map()
  if (!ids.length || !isModelConnectedOrMocked(UserRole.find)) return result
  const rows = await UserRole.find({ user: { $in: ids }, source: 'grant' })
    .select('user role')
    .populate({ path: 'role', select: 'code' })
    .lean()
  for (const row of rows || []) {
    const code = row.role?.code
    if (!code) continue
    const key = String(row.user)
    if (!result.has(key)) result.set(key, [])
    if (!result.get(key).includes(code)) result.get(key).push(code)
  }
  return result
}

/** Give a user an extra role on top of their primary one. */
export async function grantRole(userId, roleCode, assignedBy = null) {
  const roleId = await roleIdFor(roleCode)
  await UserRole.updateOne(
    { user: userId, role: roleId },
    { $setOnInsert: { user: userId, role: roleId, source: 'grant', assignedBy, assignedAt: new Date() } },
    { upsert: true },
  )
}

/** Remove an extra role. A primary role only changes through the `User.role` virtual. */
export async function revokeGrant(userId, roleCode) {
  assertKnownRole(roleCode)
  const role = await Role.findOne({ code: roleCode }).select('_id').lean()
  if (!role) return false
  const result = await UserRole.deleteOne({ user: userId, role: role._id, source: 'grant' })
  return (result?.deletedCount || 0) > 0
}

/** Remove all role assignments (primary + grants) for a deleted user. */
export async function revokeAllUserRoles(userId) {
  if (!userId || !isModelConnectedOrMocked(UserRole.deleteMany)) return 0
  const result = await UserRole.deleteMany({ user: userId })
  return result?.deletedCount || 0
}

/**
 * Roles a user holds right now: the primary role plus any granted role.
 *
 * `user.role` is the primary role the User model hydrated from UserRole when
 * the document was loaded, so no second lookup is needed for it.
 */
export async function getUserRoleCodes(user) {
  const codes = new Set(user?.role ? [user.role] : [])
  if (!user?._id || !isModelConnectedOrMocked(UserRole.find)) return [...codes]
  const grants = await UserRole.find({ user: user._id, source: 'grant' })
    .populate({ path: 'role', select: 'code' })
    .lean()
  for (const row of grants || []) {
    if (row.role?.code) codes.add(row.role.code)
  }
  return [...codes]
}

/**
 * True when the user holds `roleCode` either as primary role (fast path,
 * no database hit) or as an extra `UserRole` grant.
 */
export async function userHasRole(user, roleCode) {
  if (!user || !roleCode) return false
  if (user.role === roleCode) return true
  const codes = await getUserRoleCodes(user)
  return codes.includes(roleCode)
}

/**
 * Permission codes carried by the given roles, read from RolePermission.
 * A role that has not been seeded yet falls back to the catalog so a fresh
 * database is not locked out before `ensureRbacCatalog()` has run.
 */
export async function getPermissionsForRoleCodes(roleCodes) {
  const codes = [...new Set(roleCodes || [])]
  if (!codes.length) return []
  const roles = await Role.find({ code: { $in: codes } }).select('_id code').lean()
  const seeded = new Set((roles || []).map(r => r.code))
  const result = new Set(codes.filter(code => !seeded.has(code)).flatMap(catalogPermissionsFor))
  if (roles?.length) {
    const rows = await RolePermission.find({ role: { $in: roles.map(r => r._id) } })
      .populate({ path: 'permission', select: 'code' })
      .lean()
    for (const row of rows || []) {
      if (row.permission?.code) result.add(row.permission.code)
    }
  }
  return [...result]
}

export async function getUserPermissions(user) {
  return getPermissionsForRoleCodes(await getUserRoleCodes(user))
}
