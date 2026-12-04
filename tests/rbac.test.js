import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import User from '../src/models/User.js'
import Class from '../src/models/Class.js'
import Enrollment from '../src/models/Enrollment.js'
import Role from '../src/models/Role.js'
import Permission from '../src/models/Permission.js'
import RolePermission from '../src/models/RolePermission.js'
import UserRole from '../src/models/UserRole.js'
import { PERMISSIONS, ROLES, ROLE_PERMISSIONS } from '../src/config/rbac.js'
import {
  ensureRbacCatalog,
  getUserPermissions,
  getUserRoleCodes,
  grantRole,
  revokeAllUserRoles,
  revokeGrant,
  userHasRole,
} from '../src/services/rbac.service.js'
import { enroll, requestJoin } from '../src/services/enrollment.service.js'
import { canAccessEssay } from '../src/utils/essayAccess.js'
import { requirePermission } from '../src/middleware/auth.middleware.js'

let mongo

beforeAll(async () => {
  mongo = await MongoMemoryServer.create()
  await mongoose.connect(mongo.getUri())
  await Promise.all(Object.values(mongoose.models).map(model => model.init()))
}, 120000)

afterAll(async () => {
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
}, 30000)

beforeEach(async () => {
  await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({})))
})

const makeUser = (role, email = `${role}@example.test`) => User.create({
  name: role, email, password: 'password1', role, accountStatus: 'active',
})

const primaryRoleCodes = async (userId) => {
  const rows = await UserRole.find({ user: userId, source: 'primary' }).populate('role', 'code').lean()
  return rows.map(row => row.role.code)
}

async function runMiddleware(middleware, req) {
  const next = vi.fn()
  await middleware(req, {}, next)
  return next
}

describe('RBAC catalog', () => {
  it('seeds roles, permissions and role-permission pairs and is idempotent', async () => {
    const first = await ensureRbacCatalog()
    const second = await ensureRbacCatalog()
    const pairCount = Object.values(ROLE_PERMISSIONS).reduce((n, codes) => n + codes.length, 0)

    expect(first).toEqual({ roles: ROLES.length, permissions: PERMISSIONS.length, assignments: pairCount, removed: 0 })
    expect(second).toEqual(first)
    expect(await Role.countDocuments()).toBe(ROLES.length)
    expect(await Permission.countDocuments()).toBe(PERMISSIONS.length)
    expect(await RolePermission.countDocuments()).toBe(pairCount)
  })

  it('removes a role-permission pair the catalog no longer grants', async () => {
    await ensureRbacCatalog()
    const student = await Role.findOne({ code: 'student' })
    const stray = await Permission.findOne({ code: 'user:manage' })
    await RolePermission.create({ role: student._id, permission: stray._id })

    const result = await ensureRbacCatalog()

    expect(result.removed).toBe(1)
    expect(await RolePermission.exists({ role: student._id, permission: stray._id })).toBeNull()
  })

  it('rejects a permission code that is not resource:action', async () => {
    await expect(Permission.create({ code: 'Not A Code' })).rejects.toThrow(/resource:action/)
  })
})

describe('UserRole mirror of User.role', () => {
  it('creates one primary row when a user is created', async () => {
    const teacher = await makeUser('teacher')
    expect(await primaryRoleCodes(teacher._id)).toEqual(['teacher'])
  })

  it('replaces the primary row when the role changes', async () => {
    const user = await makeUser('student')
    user.role = 'teacher'
    await user.save()

    expect(await primaryRoleCodes(user._id)).toEqual(['teacher'])
    expect(await UserRole.countDocuments({ user: user._id })).toBe(1)
  })

  it('does not touch UserRole when an unrelated field changes', async () => {
    const user = await makeUser('student')
    const before = await UserRole.findOne({ user: user._id }).lean()
    user.name = 'Renamed'
    await user.save()
    const after = await UserRole.findOne({ user: user._id }).lean()

    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime())
  })

  it('keeps an extra granted role across a primary role change', async () => {
    const user = await makeUser('teacher')
    await grantRole(user._id, 'parent')
    user.role = 'student'
    await user.save()

    expect((await getUserRoleCodes(user)).sort()).toEqual(['parent', 'student'])
  })
})

describe('effective permissions', () => {
  beforeEach(async () => {
    await ensureRbacCatalog()
  })

  it('gives a user exactly the permissions of their role', async () => {
    const teacher = await makeUser('teacher')
    expect((await getUserPermissions(teacher)).sort()).toEqual([...ROLE_PERMISSIONS.teacher].sort())
  })

  it('adds the permissions of a granted role and drops them on revoke', async () => {
    const teacher = await makeUser('teacher')
    await grantRole(teacher._id, 'admin')
    expect(await getUserPermissions(teacher)).toContain('user:manage')

    expect(await revokeGrant(teacher._id, 'admin')).toBe(true)
    expect(await getUserPermissions(teacher)).not.toContain('user:manage')
  })

  it('cannot revoke the primary role through revokeGrant', async () => {
    const teacher = await makeUser('teacher')
    expect(await revokeGrant(teacher._id, 'teacher')).toBe(false)
    expect(await getUserRoleCodes(teacher)).toEqual(['teacher'])
  })

  it('ignores a stale primary mirror row of an old role', async () => {
    const user = await makeUser('student')
    const adminRole = await Role.findOne({ code: 'admin' })
    await UserRole.create({ user: user._id, role: adminRole._id, source: 'primary' })

    expect(await getUserPermissions(user)).not.toContain('user:manage')
  })

  it('falls back to the catalog when the database has not been seeded', async () => {
    await Promise.all([Role.deleteMany({}), Permission.deleteMany({}), RolePermission.deleteMany({})])
    const permissions = await getUserPermissions({ role: 'parent' })
    expect(permissions.sort()).toEqual([...ROLE_PERMISSIONS.parent].sort())
  })

  it('rejects an unknown role code', async () => {
    const user = await makeUser('student')
    await expect(grantRole(user._id, 'superuser')).rejects.toThrow(/Unknown role/)
  })
})

describe('requirePermission middleware', () => {
  beforeEach(async () => {
    await ensureRbacCatalog()
  })

  it('lets a user through when they hold one of the permissions', async () => {
    const teacher = await makeUser('teacher')
    const req = { user: teacher }
    const next = await runMiddleware(requirePermission('user:manage', 'essay:grade'), req)

    expect(next).toHaveBeenCalledWith()
    // The primary role is answered from the catalog, without loading grants.
    expect(req.permissions).toBeUndefined()
  })

  it('falls back to extra role grants when the primary role lacks the permission', async () => {
    const student = await makeUser('student')
    await grantRole(student._id, 'teacher')
    const req = { user: student }
    const next = await runMiddleware(requirePermission('essay:grade'), req)

    expect(next).toHaveBeenCalledWith()
    expect(req.permissions.has('essay:grade')).toBe(true)
  })

  it('answers 403 when the user holds none of them', async () => {
    const student = await makeUser('student')
    const next = await runMiddleware(requirePermission('essay:grade'), { user: student })

    expect(next.mock.calls[0][0].statusCode).toBe(403)
  })

  it('answers 401 without a user', async () => {
    const next = await runMiddleware(requirePermission('essay:grade'), {})
    expect(next.mock.calls[0][0].statusCode).toBe(401)
  })

  it('reuses permissions already resolved for the request', async () => {
    const req = { user: { _id: new mongoose.Types.ObjectId(), role: 'student' }, permissions: new Set(['essay:grade']) }
    const next = await runMiddleware(requirePermission('essay:grade'), req)
    expect(next).toHaveBeenCalledWith()
  })

  it('refuses to build a middleware with no permission', () => {
    expect(() => requirePermission()).toThrow(/at least one/)
  })

  it('refuses a permission code the catalog does not define', () => {
    expect(() => requirePermission('essay:grde')).toThrow(/unknown permission essay:grde/)
  })

  it('honours granted roles in userHasRole, canAccessEssay and revokeAllUserRoles', async () => {
    const dualUser = await makeUser('student', 'dual@example.test')
    const pupil = await makeUser('student', 'pupil@example.test')
    const cls = await Class.create({ name: 'Dual Class', teacher: dualUser._id, status: 'active' })
    await enroll(cls._id, pupil._id)
    const essay = { _id: new mongoose.Types.ObjectId(), student: pupil._id, class: cls._id, status: 'submitted' }

    expect(await userHasRole(dualUser, 'teacher')).toBe(false)
    expect(await canAccessEssay(dualUser, essay)).toBe(false)

    await grantRole(dualUser._id, 'teacher')
    expect(await userHasRole(dualUser, 'teacher')).toBe(true)
    expect(await canAccessEssay(dualUser, essay)).toBe(true)

    const removed = await revokeAllUserRoles(dualUser._id)
    expect(removed).toBe(2)
    expect(await UserRole.countDocuments({ user: dualUser._id })).toBe(0)
  })

  it('returns false from requestJoin instead of throwing E11000 when already active', async () => {
    const teacher = await makeUser('teacher', 't-join@example.test')
    const student = await makeUser('student', 's-join@example.test')
    const cls = await Class.create({ name: 'Race Class', teacher: teacher._id, status: 'active' })

    await enroll(cls._id, student._id)
    expect(await requestJoin(cls._id, student._id)).toBe(false)
    const row = await Enrollment.findOne({ class: cls._id, student: student._id }).lean()
    expect(row.status).toBe('active')
  })
})
