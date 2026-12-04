// In-memory stand-in for the Enrollment model, for tests that mock Mongoose
// models instead of running a database. The real enrollment service runs on top
// of it, so tests exercise the same queries the controllers send.
//
// Usage in a test file:
//   vi.mock('../src/models/Enrollment.js', async () => (await import('./helpers/fakeEnrollment.js')).enrollmentModule())
//   import { seedEnrollments, resetEnrollments, enrollmentRows } from './helpers/fakeEnrollment.js'
//   beforeEach(() => { resetEnrollments() })
//   seedEnrollments('class-1', ['student-1', 'student-2'])            // active
//   seedEnrollments('class-1', ['student-3'], 'pending')

let rows = []
let clock = 0

const key = value => (value === undefined || value === null ? value : String(value?._id ?? value))

const matchValue = (actual, condition) => {
  if (condition && typeof condition === 'object' && !Array.isArray(condition) && !condition._id
    && Object.keys(condition).some(k => k.startsWith('$'))) {
    return Object.entries(condition).every(([op, expected]) => {
      if (op === '$in') return expected.map(key).includes(key(actual))
      if (op === '$nin') return !expected.map(key).includes(key(actual))
      if (op === '$ne') return key(actual) !== key(expected)
      if (op === '$eq') return key(actual) === key(expected)
      throw new Error(`fakeEnrollment: unsupported operator ${op}`)
    })
  }
  return key(actual) === key(condition)
}

const matches = (row, filter = {}) => Object.entries(filter).every(([field, condition]) => matchValue(row[field], condition))

// Thenable query that also accepts the chain methods the service uses.
const query = (compute) => {
  let sortSpec = null
  const q = {
    session: () => q,
    select: () => q,
    lean: () => q,
    sort: (spec) => { sortSpec = spec; return q },
    exec: () => Promise.resolve().then(() => compute(sortSpec)),
    then: (resolve, reject) => q.exec().then(resolve, reject),
    catch: (reject) => q.exec().catch(reject),
  }
  return q
}

const sortRows = (list, spec) => {
  if (!spec) return list
  const fields = Object.entries(spec)
  return [...list].sort((a, b) => {
    for (const [field, dir] of fields) {
      const av = a[field] ? new Date(a[field]).getTime() : 0
      const bv = b[field] ? new Date(b[field]).getTime() : 0
      if (av !== bv) return (av - bv) * dir
    }
    return 0
  })
}

const applySet = (row, update = {}) => {
  Object.assign(row, update.$set || {})
  row.updatedAt = new Date(++clock)
}

const upsertRow = (filter) => {
  const row = { _id: `enrollment-${rows.length + 1}`, createdAt: new Date(++clock) }
  for (const [field, condition] of Object.entries(filter)) {
    if (!(condition && typeof condition === 'object' && Object.keys(condition).some(k => k.startsWith('$')))) row[field] = condition
  }
  return row
}

const conflicts = (candidate) => rows.some(r => key(r.class) === key(candidate.class) && key(r.student) === key(candidate.student))

export const fakeEnrollmentModel = {
  distinct: (field, filter) => query(() => {
    const seen = new Map()
    for (const row of rows.filter(r => matches(r, filter))) if (!seen.has(key(row[field]))) seen.set(key(row[field]), row[field])
    return [...seen.values()]
  }),
  exists: (filter) => query(() => {
    const row = rows.find(r => matches(r, filter))
    return row ? { _id: row._id } : null
  }),
  find: (filter) => query((spec) => sortRows(rows.filter(r => matches(r, filter)), spec).map(r => ({ ...r }))),
  findOne: (filter) => query((spec) => {
    const row = sortRows(rows.filter(r => matches(r, filter)), spec)[0]
    return row ? { ...row } : null
  }),
  countDocuments: (filter) => query(() => rows.filter(r => matches(r, filter)).length),
  updateOne: async (filter, update, options = {}) => {
    const row = rows.find(r => matches(r, filter))
    if (row) {
      applySet(row, update)
      return { matchedCount: 1, modifiedCount: 1 }
    }
    if (!options.upsert) return { matchedCount: 0, modifiedCount: 0 }
    const created = upsertRow(filter)
    if (conflicts(created)) {
      const error = new Error('E11000 duplicate key error collection: enrollments')
      error.code = 11000
      throw error
    }
    applySet(created, update)
    rows.push(created)
    return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 }
  },
  updateMany: async (filter, update) => {
    const hit = rows.filter(r => matches(r, filter))
    hit.forEach(r => applySet(r, update))
    return { matchedCount: hit.length, modifiedCount: hit.length }
  },
  deleteMany: async (filter) => {
    const before = rows.length
    rows = rows.filter(r => !matches(r, filter))
    return { deletedCount: before - rows.length }
  },
}

export const enrollmentModule = () => ({
  default: fakeEnrollmentModel,
  ENROLLMENT_STATUSES: ['pending', 'active', 'removed'],
})

/** Adds rows; join order follows the order given. */
export const seedEnrollments = (classId, studentIds, status = 'active') => {
  for (const studentId of [].concat(studentIds || [])) {
    const at = new Date(++clock)
    const existing = rows.find(r => key(r.class) === key(classId) && key(r.student) === key(studentId))
    const values = {
      status,
      requestedAt: at,
      joinedAt: status === 'active' ? at : null,
      removedAt: status === 'removed' ? at : null,
    }
    if (existing) Object.assign(existing, values)
    else rows.push({ _id: `enrollment-${rows.length + 1}`, class: classId, student: studentId, createdAt: at, ...values })
  }
}

export const resetEnrollments = () => { rows = []; clock = 0 }

/** Snapshot of the rows, optionally filtered, for assertions. */
export const enrollmentRows = (filter = {}) => rows.filter(r => matches(r, filter)).map(r => ({ ...r }))

/** Student ids (as strings) with the given status in a class. */
export const rosterOf = (classId, status = 'active') =>
  sortRows(rows.filter(r => key(r.class) === key(classId) && r.status === status), { joinedAt: 1, requestedAt: 1, createdAt: 1 })
    .map(r => key(r.student))
