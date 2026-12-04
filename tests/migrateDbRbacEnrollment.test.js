import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'

import Enrollment from '../src/models/Enrollment.js'
import ParentStudentLink from '../src/models/ParentStudentLink.js'
import UserRole from '../src/models/UserRole.js'
import Role from '../src/models/Role.js'
import { runMigration } from '../scripts/migrateDbRbacEnrollment.mjs'

const { ObjectId } = mongoose.Types

let mongo
const ids = {}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create()
  await mongoose.connect(mongo.getUri())
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()))
}, 120000)

afterAll(async () => {
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
}, 30000)

// Legacy documents are inserted through the raw driver: the schemas no longer
// declare the array fields, and User.create would already write UserRole rows.
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})))
  const db = mongoose.connection.db
  await Promise.all(['users', 'classes'].map(name => db.collection(name).deleteMany({})))

  for (const key of ['teacher', 'student1', 'student2', 'student3', 'parent', 'odd', 'classA']) ids[key] = new ObjectId()
  await db.collection('users').insertMany([
    { _id: ids.teacher, role: 'teacher', email: 't@x.test' },
    { _id: ids.student1, role: 'student', email: 's1@x.test', parents: [] },
    { _id: ids.student2, role: 'student', email: 's2@x.test', parents: [ids.parent] },
    { _id: ids.student3, role: 'student', email: 's3@x.test' },
    { _id: ids.parent, role: 'parent', email: 'p@x.test', children: [ids.student1, String(ids.student3), 'not-an-id', ids.teacher] },
    { _id: ids.odd, role: 'superuser', email: 'odd@x.test' },
  ])
  await db.collection('classes').insertOne({
    _id: ids.classA,
    teacher: ids.teacher,
    name: 'A',
    status: 'active',
    // student1 is in both arrays: membership wins. 'bad' and the teacher are skipped.
    students: [ids.student1, 'bad', ids.teacher],
    pendingStudents: [ids.student1, ids.student2],
    createdAt: new Date('2026-01-01T00:00:00Z'),
  })
  // student3's link was revoked after the new code shipped: it must stay revoked.
  await ParentStudentLink.create({
    parent: ids.parent, student: ids.student3, status: 'revoked', revokedAt: new Date(),
  })
})

describe('migrateDbRbacEnrollment', () => {
  it('reports the plan in dry-run mode without writing anything', async () => {
    const report = await runMigration()

    expect(report.mode).toBe('dry-run')
    expect(report.enrollments).toMatchObject({ legacyClasses: 1, insertActive: 1, insertPending: 1, skippedInvalid: 2 })
    expect(report.parentLinks).toMatchObject({ insert: 2, alreadyPresent: 1, skippedInvalid: 2 })
    expect(report.userRoles).toMatchObject({ upsert: 5, skippedUnknownRole: 1, catalogMissing: true, legacyRoleFields: 6, unsetUsers: 0 })
    expect(report.userRoles.unknownRoleUsers).toEqual([{ user: String(ids.odd), role: 'superuser' }])

    expect(await Enrollment.countDocuments()).toBe(0)
    expect(await ParentStudentLink.countDocuments()).toBe(1)
    expect(await UserRole.countDocuments()).toBe(0)
    const cls = await mongoose.connection.db.collection('classes').findOne({ _id: ids.classA })
    expect(cls.students).toHaveLength(3)
  })

  it('moves legacy arrays into rows, unsets them, and is idempotent', async () => {
    const first = await runMigration({ apply: true })
    expect(first.enrollments.unsetClasses).toBe(1)
    expect(first.parentLinks.unsetUsers).toBe(3)

    const rows = await Enrollment.find({ class: ids.classA }).lean()
    const byStudent = Object.fromEntries(rows.map(row => [String(row.student), row.status]))
    expect(byStudent).toEqual({ [ids.student1]: 'active', [ids.student2]: 'pending' })

    const links = await ParentStudentLink.find({ parent: ids.parent }).lean()
    const linkByStudent = Object.fromEntries(links.map(link => [String(link.student), link.status]))
    expect(linkByStudent).toEqual({
      [ids.student1]: 'active',
      [ids.student2]: 'active',
      [ids.student3]: 'revoked',
    })

    const roles = await Role.find().lean()
    const codeOf = new Map(roles.map(role => [String(role._id), role.code]))
    const primary = await UserRole.find({ source: 'primary' }).lean()
    expect(primary).toHaveLength(5)
    expect(codeOf.get(String(primary.find(row => String(row.user) === String(ids.parent)).role))).toBe('parent')

    const db = mongoose.connection.db
    expect(await db.collection('classes').countDocuments({ students: { $exists: true } })).toBe(0)
    expect(await db.collection('classes').countDocuments({ pendingStudents: { $exists: true } })).toBe(0)
    expect(await db.collection('users').countDocuments({ $or: [{ children: { $exists: true } }, { parents: { $exists: true } }] })).toBe(0)
    // users.role is gone wherever a primary row holds it; the unknown code stays for review.
    expect(first.userRoles).toMatchObject({ unsetUsers: 5, unsetNotReady: 0 })
    expect(await db.collection('users').countDocuments({ role: { $exists: true } })).toBe(1)
    expect((await db.collection('users').findOne({ _id: ids.odd })).role).toBe('superuser')

    const second = await runMigration({ apply: true })
    expect(second.enrollments).toMatchObject({ legacyClasses: 0, insertActive: 0, insertPending: 0, promoted: 0 })
    expect(second.parentLinks).toMatchObject({ legacyUsers: 0, insert: 0 })
    expect(second.userRoles).toMatchObject({ upsert: 0, alreadyPresent: 5, removedStale: 0 })
    expect(await Enrollment.countDocuments()).toBe(2)
    expect(await ParentStudentLink.countDocuments()).toBe(3)
    expect(await UserRole.countDocuments()).toBe(5)
  })

  it('promotes a pending row the legacy roster lists as a member, and keeps a removed row', async () => {
    await Enrollment.create({ class: ids.classA, student: ids.student1, status: 'pending' })
    await Enrollment.create({ class: ids.classA, student: ids.student2, status: 'removed' })

    const report = await runMigration({ apply: true, keepLegacy: true })

    expect(report.enrollments).toMatchObject({ promoted: 1, alreadyPresent: 1, unsetClasses: 0 })
    const rows = await Enrollment.find({ class: ids.classA }).lean()
    const byStudent = Object.fromEntries(rows.map(row => [String(row.student), row.status]))
    expect(byStudent).toEqual({ [ids.student1]: 'active', [ids.student2]: 'removed' })
    const cls = await mongoose.connection.db.collection('classes').findOne({ _id: ids.classA })
    expect(cls.students).toHaveLength(3)
  })

  it('replaces a stale primary role row when User.role changed', async () => {
    await runMigration({ apply: true })
    const db = mongoose.connection.db
    await db.collection('users').updateOne({ _id: ids.teacher }, { $set: { role: 'admin' } })

    const report = await runMigration({ apply: true })

    expect(report.userRoles).toMatchObject({ upsert: 1, removedStale: 1 })
    const rows = await UserRole.find({ user: ids.teacher }).populate('role', 'code').lean()
    expect(rows.map(row => row.role.code)).toEqual(['admin'])
    expect(report.userRoles.unsetUsers).toBe(1)
    expect((await db.collection('users').findOne({ _id: ids.teacher })).role).toBeUndefined()
  })

  it('keeps users.role with --keep-legacy', async () => {
    const report = await runMigration({ apply: true, keepLegacy: true })
    expect(report.userRoles.unsetUsers).toBe(0)
    expect(await mongoose.connection.db.collection('users').countDocuments({ role: { $exists: true } })).toBe(6)
  })
  it('drops indexes on the legacy fields, reporting them in dry-run and keeping them with --keep-legacy', async () => {
    const db = mongoose.connection.db
    await db.collection('users').createIndex({ accountStatus: 1, role: 1, createdAt: -1 })
    await db.collection('classes').createIndex({ students: 1 })
    const legacy = ['users.accountStatus_1_role_1_createdAt_-1', 'classes.students_1']

    const dry = await runMigration()
    expect(dry.legacyIndexes).toEqual({ found: legacy, dropped: [] })
    const kept = await runMigration({ apply: true, keepLegacy: true })
    expect(kept.legacyIndexes.dropped).toEqual([])

    const applied = await runMigration({ apply: true })
    expect(applied.legacyIndexes).toEqual({ found: legacy, dropped: legacy })
    const names = async (name) => (await db.collection(name).indexes()).map(index => index.name)
    expect(await names('users')).not.toContain('accountStatus_1_role_1_createdAt_-1')
    expect(await names('classes')).not.toContain('students_1')
    expect((await runMigration({ apply: true })).legacyIndexes).toEqual({ found: [], dropped: [] })
  })
})
