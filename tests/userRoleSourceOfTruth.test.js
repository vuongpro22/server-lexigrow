import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import User from '../src/models/User.js'
import UserRole from '../src/models/UserRole.js'
import Role from '../src/models/Role.js'
import ParentStudentLink from '../src/models/ParentStudentLink.js'
import { ensureRbacCatalog, getUserRoleCodes, grantRole } from '../src/services/rbac.service.js'

// UserRole is the only storage for a user's primary role; the users
// collection must not carry a `role` field, yet callers keep `user.role`.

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
  await ensureRbacCatalog()
})

const make = (role, email) => User.create({ name: email, email, password: 'password1', ...(role ? { role } : {}) })
const rawUser = (id) => mongoose.connection.collection('users').findOne({ _id: id })
const primaryCode = async (id) => {
  const row = await UserRole.findOne({ user: id, source: 'primary' }).populate('role', 'code').lean()
  return row?.role?.code
}

describe('User.role is backed by UserRole', () => {
  it('stores the role only in UserRole and defaults to student', async () => {
    const teacher = await make('teacher', 't@example.test')
    const plain = await make(null, 's@example.test')
    expect(teacher.role).toBe('teacher')
    expect(plain.role).toBe('student')
    expect(await rawUser(teacher._id)).not.toHaveProperty('role')
    expect(await rawUser(plain._id)).not.toHaveProperty('role')
    expect(await primaryCode(teacher._id)).toBe('teacher')
    expect(await primaryCode(plain._id)).toBe('student')
  })

  it('rejects an unknown role code', async () => {
    await expect(make('user', 'bad@example.test')).rejects.toThrow(/role/)
    expect(await User.countDocuments({ email: 'bad@example.test' })).toBe(0)
  })

  it('hydrates role on hydrated, lean, selected and populated reads', async () => {
    const teacher = await make('teacher', 't@example.test')
    expect((await User.findById(teacher._id)).role).toBe('teacher')
    expect((await User.findById(teacher._id).lean()).role).toBe('teacher')
    expect((await User.find({}).lean())[0].role).toBe('teacher')
    expect((await User.findById(teacher._id).select('name role').lean()).role).toBe('teacher')
    expect(await User.findById(teacher._id).select('name').lean()).not.toHaveProperty('role')
    expect((await User.findById(teacher._id)).toJSON().role).toBe('teacher')
    expect(JSON.parse(JSON.stringify(await User.findById(teacher._id))).role).toBe('teacher')

    const child = await make('student', 'kid@example.test')
    const link = await ParentStudentLink.create({ parent: teacher._id, student: child._id, status: 'active' })
    const lean = await ParentStudentLink.findById(link._id).populate('parent', 'name role').populate('student', 'name').lean()
    expect(lean.parent.role).toBe('teacher')
    expect(lean.student).not.toHaveProperty('role')
    const hydrated = await ParentStudentLink.findById(link._id).populate('student')
    expect(hydrated.student.role).toBe('student')
    expect(hydrated.toJSON().student.role).toBe('student')
  })

  it('ignores a legacy role field still present on the raw document', async () => {
    const user = await make('teacher', 'legacy@example.test')
    await mongoose.connection.collection('users').updateOne({ _id: user._id }, { $set: { role: 'admin' } })
    expect((await User.findById(user._id)).role).toBe('teacher')
    expect((await User.findById(user._id).lean()).role).toBe('teacher')
    expect(await User.countDocuments({ role: 'admin' })).toBe(0)
  })

  it('translates role filters for find, count, distinct and updates', async () => {
    const t1 = await make('teacher', 't1@example.test')
    await make('teacher', 't2@example.test')
    const admin = await make('admin', 'a@example.test')
    await make('student', 's@example.test')
    await grantRole(admin._id, 'teacher') // grants are not the primary role

    expect(await User.countDocuments({ role: 'teacher' })).toBe(2)
    expect(await User.countDocuments({ role: { $in: ['admin', 'student'] } })).toBe(2)
    expect(await User.countDocuments({ role: { $ne: 'teacher' } })).toBe(2)
    expect((await User.find({ role: 'admin' }).distinct('_id')).map(String)).toEqual([String(admin._id)])
    expect(await User.countDocuments({ $or: [{ role: 'admin' }, { email: 's@example.test' }] })).toBe(2)
    expect((await User.findOne({ _id: t1._id, role: 'admin' }))).toBeNull()

    const miss = await User.updateOne({ _id: t1._id, role: 'parent' }, { $set: { name: 'x' } })
    expect(miss.matchedCount).toBe(0)
    const hit = await User.updateOne({ _id: t1._id, role: 'teacher' }, { $set: { name: 'x' } })
    expect(hit.matchedCount).toBe(1)
  })

  it('changes the primary role through save and keeps grants', async () => {
    const user = await make('student', 'mover@example.test')
    await grantRole(user._id, 'parent')
    const loaded = await User.findById(user._id)
    loaded.role = 'teacher'
    await loaded.save()

    expect(await primaryCode(user._id)).toBe('teacher')
    expect(await UserRole.countDocuments({ user: user._id, source: 'primary' })).toBe(1)
    expect((await getUserRoleCodes(await User.findById(user._id))).sort()).toEqual(['parent', 'teacher'])

    // An unrelated save does not touch the role row.
    const again = await User.findById(user._id)
    again.name = 'renamed'
    await again.save()
    expect(await primaryCode(user._id)).toBe('teacher')
  })

  it('stores roles for insertMany', async () => {
    const docs = await User.insertMany([
      { name: 'a', email: 'im1@example.test', password: 'password1', role: 'parent' },
      { name: 'b', email: 'im2@example.test', password: 'password1' },
    ])
    expect(await primaryCode(docs[0]._id)).toBe('parent')
    expect(await primaryCode(docs[1]._id)).toBe('student')
    expect(await rawUser(docs[0]._id)).not.toHaveProperty('role')
  })

  it('drops role from users that have no primary row', async () => {
    const user = await make('teacher', 'orphan@example.test')
    await UserRole.deleteMany({ user: user._id })
    expect((await User.findById(user._id)).role).toBeUndefined()
    expect(await User.findById(user._id).lean()).not.toHaveProperty('role')
    expect(await Role.countDocuments()).toBeGreaterThan(0)
  })
})

describe('User.role query-update guard', () => {
  it('refuses to change role through a query update', async () => {
    const user = await make('student', 'guard@example.test')
    await expect(User.updateOne({ _id: user._id }, { $set: { role: 'admin' } })).rejects.toThrow(/save\(\)/)
    await expect(User.findByIdAndUpdate(user._id, { role: 'admin' })).rejects.toThrow(/save\(\)/)
    expect((await User.findById(user._id)).role).toBe('student')
  })
})

describe('admin user list reads roles from UserRole', () => {
  it('filters by role and counts roles from primary rows', async () => {
    const { getUsers } = await import('../src/controllers/admin.user.controller.js')
    await make('teacher', 'lt1@example.test')
    await make('teacher', 'lt2@example.test')
    await make('admin', 'la@example.test')
    const gone = await make('student', 'gone@example.test')
    await User.updateOne({ _id: gone._id }, { $set: { accountStatus: 'deleted' } })

    const out = await new Promise((resolve) => {
      const res = { status() { return this }, json(body) { resolve(body); return this } }
      getUsers({ query: { role: 'teacher' } }, res, resolve)
    })
    expect(out.total).toBe(2)
    expect(out.data.every(user => user.role === 'teacher')).toBe(true)
    expect(out.summary.roleCounts).toEqual({ teacher: 2, admin: 1 })
  })
})

describe('role hydration with +field selects', () => {
  it('keeps role when a query adds a select:false field', async () => {
    const admin = await make('admin', 'plus@example.test')
    const login = await User.findOne({ email: 'plus@example.test' }).select('+password')
    expect(login.role).toBe('admin')
    expect(login.password).toBeTruthy()
    expect(login.toJSON().role).toBe('admin')
    expect((await User.findById(admin._id).select('+password +resetPasswordCode +resetPasswordExpire')).role).toBe('admin')
    expect((await User.findById(admin._id).select('+emailChange').lean()).role).toBe('admin')
    // An inclusive projection that also adds a hidden field still leaves role out.
    expect(await User.findById(admin._id).select('name +password').lean()).not.toHaveProperty('role')
  })
})

describe('failed role writes do not leave orphan users', () => {
  it('removes a newly created user when its primary row cannot be stored', async () => {
    const spy = vi.spyOn(UserRole, 'updateOne').mockRejectedValueOnce(new Error('role write failed'))
    try {
      await expect(make('teacher', 'orphaned@example.test')).rejects.toThrow('role write failed')
    } finally {
      spy.mockRestore()
    }
    expect(await User.countDocuments({ email: 'orphaned@example.test' })).toBe(0)
    // The email is free again, so a retry succeeds.
    expect((await make('teacher', 'orphaned@example.test')).role).toBe('teacher')
  })

  it('keeps an existing user when a role change cannot be stored', async () => {
    const user = await make('student', 'keeper@example.test')
    const loaded = await User.findById(user._id)
    loaded.role = 'teacher'
    const spy = vi.spyOn(UserRole, 'updateOne').mockRejectedValueOnce(new Error('role write failed'))
    try {
      await expect(loaded.save()).rejects.toThrow('role write failed')
    } finally {
      spy.mockRestore()
    }
    expect((await User.findById(user._id)).role).toBe('student')
  })

  it('removes the unsynced users of a failed insertMany', async () => {
    let calls = 0
    const original = UserRole.updateOne.bind(UserRole)
    const failing = vi.spyOn(UserRole, 'updateOne').mockImplementation((...args) => {
      calls += 1
      if (calls === 2) return Promise.reject(new Error('role write failed'))
      return original(...args)
    })
    try {
      await expect(User.insertMany([
        { name: 'a', email: 'ok@example.test', password: 'password1' },
        { name: 'b', email: 'fail1@example.test', password: 'password1' },
        { name: 'c', email: 'fail2@example.test', password: 'password1' },
      ])).rejects.toThrow('role write failed')
    } finally {
      failing.mockRestore()
    }
    expect((await User.find({}).lean()).map(u => [u.email, u.role])).toEqual([['ok@example.test', 'student']])
  })
})
