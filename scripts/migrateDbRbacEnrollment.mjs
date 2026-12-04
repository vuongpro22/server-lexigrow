/**
 * One-off, idempotent migration for the refactor/db-rbac-enrollment schema.
 *
 *   1. Class.students / Class.pendingStudents  -> Enrollment rows
 *   2. User.children / User.parents             -> ParentStudentLink rows
 *   3. User.role                                -> UserRole `primary` rows (+ RBAC catalog)
 *   4. $unset the legacy array fields once their rows exist
 *   5. $unset users.role once the user has its primary UserRole row
 *   6. drop indexes on those legacy fields (users.role, classes.students/pendingStudents)
 *      (UserRole is the single source of truth; the User model no longer
 *      stores `role`). Users whose legacy role is not a known code keep the
 *      field and are reported, so an operator can decide what they should be.
 *
 * Legacy fields are read through the raw driver collections because the
 * Mongoose schemas no longer declare them.
 *
 * Rows that already exist win over the legacy arrays: a link revoked or an
 * enrollment removed after the new code shipped is never re-activated.
 *
 * Usage (dry run is the default and writes nothing):
 *   node scripts/migrateDbRbacEnrollment.mjs
 *   RUN_DB_RBAC_MIGRATION=true node scripts/migrateDbRbacEnrollment.mjs --apply
 *   ... --apply --keep-legacy     # write rows but leave the legacy arrays in place
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { pathToFileURL } from 'node:url'
import Enrollment from '../src/models/Enrollment.js'
import ParentStudentLink from '../src/models/ParentStudentLink.js'
import UserRole from '../src/models/UserRole.js'
import Role from '../src/models/Role.js'
import { ROLE_CODES } from '../src/config/rbac.js'
import { ensureRbacCatalog } from '../src/services/rbac.service.js'

const { ObjectId } = mongoose.Types

const toObjectId = (value) => {
  if (value instanceof ObjectId) return value
  const raw = value && typeof value === 'object' && value._id ? value._id : value
  if (raw instanceof ObjectId) return raw
  return typeof raw === 'string' && ObjectId.isValid(raw) && String(new ObjectId(raw)) === raw.toLowerCase()
    ? new ObjectId(raw)
    : null
}

const asArray = (value) => (Array.isArray(value) ? value : [])

// Legacy `users.role` wins while it is still present (an older deployment may
// still be writing it); once it has been unset, the primary UserRole row is used.
async function loadUserRoles(db) {
  const docs = await db.collection('users').find({}, { projection: { _id: 1, role: 1 } }).toArray()
  const roleOf = new Map()
  const legacy = new Set()
  for (const doc of docs) {
    if (doc.role !== undefined) {
      roleOf.set(String(doc._id), doc.role)
      legacy.add(String(doc._id))
    }
  }
  const missing = docs.filter(doc => !roleOf.has(String(doc._id))).map(doc => doc._id)
  if (missing.length) {
    const rows = await UserRole.find({ user: { $in: missing }, source: 'primary' })
      .select('user role').populate({ path: 'role', select: 'code' }).lean()
    for (const row of rows) if (row.role?.code) roleOf.set(String(row.user), row.role.code)
  }
  return { roleOf, legacy }
}

async function migrateEnrollments({ db, roleOf, apply, keepLegacy, report }) {
  const classes = db.collection('classes')
  const legacy = await classes.find(
    { $or: [{ students: { $exists: true } }, { pendingStudents: { $exists: true } }] },
    { projection: { _id: 1, students: 1, pendingStudents: 1, createdAt: 1 } },
  ).toArray()

  const wanted = new Map() // "class:student" -> { class, student, status }
  for (const cls of legacy) {
    const add = (value, status) => {
      const student = toObjectId(value)
      if (!student || roleOf.get(String(student)) !== 'student') {
        report.enrollments.skippedInvalid += 1
        return
      }
      const key = `${cls._id}:${student}`
      // Being in `students` beats a stale entry in `pendingStudents`.
      if (wanted.get(key)?.status === 'active') return
      wanted.set(key, { class: cls._id, student, status, at: cls.createdAt || new Date() })
    }
    asArray(cls.pendingStudents).forEach(value => add(value, 'pending'))
    asArray(cls.students).forEach(value => add(value, 'active'))
  }

  const pairs = [...wanted.values()]
  const existing = pairs.length
    ? await Enrollment.find({ $or: pairs.map(({ class: c, student }) => ({ class: c, student })) })
      .select('class student status').lean()
    : []
  const existingByKey = new Map(existing.map(row => [`${row.class}:${row.student}`, row]))

  const ops = []
  for (const pair of pairs) {
    const row = existingByKey.get(`${pair.class}:${pair.student}`)
    if (!row) {
      report.enrollments[pair.status === 'active' ? 'insertActive' : 'insertPending'] += 1
      ops.push({
        updateOne: {
          filter: { class: pair.class, student: pair.student },
          update: {
            $setOnInsert: {
              class: pair.class,
              student: pair.student,
              status: pair.status,
              requestedAt: pair.at,
              joinedAt: pair.status === 'active' ? pair.at : null,
            },
          },
          upsert: true,
        },
      })
    } else if (row.status === 'pending' && pair.status === 'active') {
      report.enrollments.promoted += 1
      ops.push({
        updateOne: {
          filter: { _id: row._id, status: 'pending' },
          update: { $set: { status: 'active', joinedAt: pair.at } },
        },
      })
    } else {
      report.enrollments.alreadyPresent += 1
    }
  }

  report.enrollments.legacyClasses = legacy.length
  if (!apply) return
  if (ops.length) await Enrollment.bulkWrite(ops, { ordered: false })
  if (!keepLegacy && legacy.length) {
    const result = await classes.updateMany(
      { _id: { $in: legacy.map(cls => cls._id) } },
      { $unset: { students: '', pendingStudents: '' } },
    )
    report.enrollments.unsetClasses = result.modifiedCount
  }
}

async function migrateParentLinks({ db, roleOf, apply, keepLegacy, report }) {
  const users = db.collection('users')
  const legacy = await users.find(
    { $or: [{ children: { $exists: true } }, { parents: { $exists: true } }] },
    { projection: { _id: 1, role: 1, children: 1, parents: 1 } },
  ).toArray()

  const wanted = new Map() // "parent:student" -> { parent, student }
  const add = (parentValue, studentValue) => {
    const parent = toObjectId(parentValue)
    const student = toObjectId(studentValue)
    if (!parent || !student
      || roleOf.get(String(parent)) !== 'parent'
      || roleOf.get(String(student)) !== 'student') {
      report.parentLinks.skippedInvalid += 1
      return
    }
    wanted.set(`${parent}:${student}`, { parent, student })
  }
  for (const user of legacy) {
    asArray(user.children).forEach(child => add(user._id, child))
    asArray(user.parents).forEach(parent => add(parent, user._id))
  }

  const pairs = [...wanted.values()]
  const existing = pairs.length
    ? await ParentStudentLink.find({ $or: pairs }).select('parent student').lean()
    : []
  const existingKeys = new Set(existing.map(row => `${row.parent}:${row.student}`))

  const ops = []
  for (const pair of pairs) {
    if (existingKeys.has(`${pair.parent}:${pair.student}`)) {
      // Active or revoked, the link row is authoritative.
      report.parentLinks.alreadyPresent += 1
      continue
    }
    report.parentLinks.insert += 1
    ops.push({
      updateOne: {
        filter: pair,
        update: {
          $setOnInsert: {
            ...pair,
            relationship: 'guardian',
            status: 'active',
            linkedAt: new Date(),
            revokedAt: null,
            revokedBy: null,
          },
        },
        upsert: true,
      },
    })
  }

  report.parentLinks.legacyUsers = legacy.length
  if (!apply) return
  if (ops.length) await ParentStudentLink.bulkWrite(ops, { ordered: false })
  if (!keepLegacy && legacy.length) {
    const result = await users.updateMany(
      { _id: { $in: legacy.map(user => user._id) } },
      { $unset: { children: '', parents: '' } },
    )
    report.parentLinks.unsetUsers = result.modifiedCount
  }
}

async function migrateUserRoles({ roleOf, legacy, apply, report }) {
  if (apply) report.userRoles.catalog = await ensureRbacCatalog()

  const roles = await Role.find({ code: { $in: ROLE_CODES } }).select('_id code').lean()
  const roleId = new Map(roles.map(role => [role.code, role._id]))
  if (!apply && roleId.size < ROLE_CODES.length) {
    // Dry run against a database that has never seen the catalog: every user
    // needs a primary row, but there are no Role ids to compare against yet.
    report.userRoles.catalogMissing = true
  }

  const primary = await UserRole.find({ source: 'primary' }).select('user role').lean()
  const primaryByUser = new Map()
  for (const row of primary) {
    const key = String(row.user)
    if (!primaryByUser.has(key)) primaryByUser.set(key, [])
    primaryByUser.get(key).push(String(row.role))
  }

  const upserts = []
  const stale = []
  for (const [userId, code] of roleOf) {
    if (!ROLE_CODES.includes(code)) {
      report.userRoles.skippedUnknownRole += 1
      report.userRoles.unknownRoleUsers.push({ user: userId, role: code ?? null })
      continue
    }
    const wantedRole = roleId.get(code)
    const current = primaryByUser.get(userId) || []
    if (wantedRole && current.length === 1 && current[0] === String(wantedRole)) {
      report.userRoles.alreadyPresent += 1
      continue
    }
    report.userRoles.upsert += 1
    if (!wantedRole) continue
    const user = new ObjectId(userId)
    upserts.push({
      updateOne: {
        filter: { user, role: wantedRole },
        update: {
          $set: { source: 'primary' },
          $setOnInsert: { user, role: wantedRole, assignedAt: new Date() },
        },
        upsert: true,
      },
    })
    if (current.some(id => id !== String(wantedRole))) stale.push({ user, keep: wantedRole })
  }

  const legacyValid = [...legacy].filter(id => ROLE_CODES.includes(roleOf.get(id)))
  report.userRoles.legacyRoleFields = legacy.size
  if (!apply) return
  if (upserts.length) await UserRole.bulkWrite(upserts, { ordered: false })
  for (const { user, keep } of stale) {
    const result = await UserRole.deleteMany({ user, source: 'primary', role: { $ne: keep } })
    report.userRoles.removedStale += result.deletedCount || 0
  }
  return legacyValid
}

// Step 5: drop users.role only where the primary row now matches it.
async function unsetLegacyRoles({ db, roleOf, apply, keepLegacy, report }, candidates) {
  if (!apply || keepLegacy || !candidates?.length) return
  const roles = await Role.find({ code: { $in: ROLE_CODES } }).select('_id code').lean()
  const codeOf = new Map(roles.map(role => [String(role._id), role.code]))
  const rows = await UserRole.find({ user: { $in: candidates.map(id => new ObjectId(id)) }, source: 'primary' })
    .select('user role').lean()
  const stored = new Map()
  for (const row of rows) {
    const key = String(row.user)
    stored.set(key, stored.has(key) ? null : codeOf.get(String(row.role)))
  }
  const ready = candidates.filter(id => stored.get(id) && stored.get(id) === roleOf.get(id))
  report.userRoles.unsetNotReady = candidates.length - ready.length
  if (!ready.length) return
  const result = await db.collection('users').updateMany(
    { _id: { $in: ready.map(id => new ObjectId(id)) } },
    { $unset: { role: '' } },
  )
  report.userRoles.unsetUsers = result.modifiedCount
}

// Step 6: drop indexes on the legacy fields; the new code never queries them.
const LEGACY_INDEX_FIELDS = { users: ['role'], classes: ['students', 'pendingStudents'] }

async function dropLegacyIndexes({ db, apply, keepLegacy, report }) {
  for (const [collection, fields] of Object.entries(LEGACY_INDEX_FIELDS)) {
    let indexes
    try {
      indexes = await db.collection(collection).indexes()
    } catch (error) {
      if (error?.codeName === 'NamespaceNotFound' || error?.code === 26) continue
      throw error
    }
    for (const index of indexes) {
      if (index.name === '_id_' || !Object.keys(index.key || {}).some(key => fields.includes(key))) continue
      report.legacyIndexes.found.push(`${collection}.${index.name}`)
      if (!apply || keepLegacy) continue
      await db.collection(collection).dropIndex(index.name)
      report.legacyIndexes.dropped.push(`${collection}.${index.name}`)
    }
  }
}

export function emptyReport(apply) {
  return {
    mode: apply ? 'apply' : 'dry-run',
    enrollments: {
      legacyClasses: 0, insertActive: 0, insertPending: 0, promoted: 0,
      alreadyPresent: 0, skippedInvalid: 0, unsetClasses: 0,
    },
    parentLinks: { legacyUsers: 0, insert: 0, alreadyPresent: 0, skippedInvalid: 0, unsetUsers: 0 },
    userRoles: {
      upsert: 0, alreadyPresent: 0, skippedUnknownRole: 0, unknownRoleUsers: [], removedStale: 0,
      legacyRoleFields: 0, unsetUsers: 0, unsetNotReady: 0, catalogMissing: false, catalog: null,
    },
    legacyIndexes: { found: [], dropped: [] },
  }
}

/**
 * Run the migration on the current mongoose connection.
 * `apply: false` reads only and reports what would change.
 */
export async function runMigration({ apply = false, keepLegacy = false } = {}) {
  const db = mongoose.connection.db
  if (!db) throw new Error('runMigration needs an open mongoose connection')
  const report = emptyReport(apply)
  const { roleOf, legacy } = await loadUserRoles(db)
  const context = { db, roleOf, legacy, apply, keepLegacy, report }

  if (apply) await Promise.all([Enrollment.init(), ParentStudentLink.init(), UserRole.init()])
  await migrateEnrollments(context)
  await migrateParentLinks(context)
  const unsetCandidates = await migrateUserRoles(context)
  await unsetLegacyRoles(context, unsetCandidates)
  await dropLegacyIndexes(context)
  return report
}

async function main() {
  const apply = process.argv.includes('--apply')
  const keepLegacy = process.argv.includes('--keep-legacy')
  if (apply && process.env.RUN_DB_RBAC_MIGRATION !== 'true') {
    throw new Error('Set RUN_DB_RBAC_MIGRATION=true together with --apply to write changes')
  }
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set')

  await mongoose.connect(process.env.MONGO_URI, apply ? {} : { autoIndex: false, autoCreate: false })
  try {
    const host = mongoose.connection.host
    const name = mongoose.connection.name
    console.log(`[migrate] ${apply ? 'APPLY' : 'DRY RUN'} on ${host}/${name}`)
    const report = await runMigration({ apply, keepLegacy })
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await mongoose.disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('[migrate] failed:', error.message)
    process.exitCode = 1
  })
}
