import Class from '../models/Class.js'
import Enrollment from '../models/Enrollment.js'
import User from '../models/User.js'

/**
 * Single entry point for class membership. Controllers never read or write a
 * roster on Class; they ask this service, which reads the Enrollment table.
 */

const toArray = value => (Array.isArray(value) ? value : [value]).filter(v => v !== undefined && v !== null && v !== '')
const idOf = value => String(value?._id ?? value)
const sessionOpts = session => (session ? { session } : {})

const withSession = (query, session) => (session ? query.session(session) : query)

/** Distinct active student ids of one or more classes. */
export async function getActiveStudentIds(classIds, { session } = {}) {
  const ids = toArray(classIds)
  if (ids.length === 0) return []
  return withSession(Enrollment.distinct('student', { class: { $in: ids }, status: 'active' }), session)
}

/** Distinct class ids a student (or several students) belongs to. */
export async function getClassIdsForStudent(studentIds, { status = 'active', session } = {}) {
  const ids = toArray(studentIds)
  if (ids.length === 0) return []
  return withSession(Enrollment.distinct('class', { student: { $in: ids }, status }), session)
}

/**
 * Class filter for "classes this student is in", to merge with other Class
 * conditions: `Class.find(await studentClassFilter(id, { status: 'active' }))`.
 */
export async function studentClassFilter(studentIds, extra = {}, options = {}) {
  const classIds = await getClassIdsForStudent(studentIds, options)
  return { ...extra, _id: { $in: classIds } }
}

/** Most recently updated active class of a student, as a Class query. */
export async function findActiveClassForStudent(studentId, { session } = {}) {
  const filter = await studentClassFilter(studentId, { status: 'active' }, { session })
  return Class.findOne(filter).sort({ updatedAt: -1 })
}

export async function isEnrolled(classId, studentId, { session } = {}) {
  if (!classId || !studentId) return false
  return Boolean(await withSession(Enrollment.exists({ class: classId, student: studentId, status: 'active' }), session))
}

export async function isPending(classId, studentId) {
  if (!classId || !studentId) return false
  return Boolean(await Enrollment.exists({ class: classId, student: studentId, status: 'pending' }))
}

/** True when the student is an active member of any of the given classes. */
export async function isEnrolledInAny(classIds, studentIds) {
  const classes = toArray(classIds)
  const students = toArray(studentIds)
  if (classes.length === 0 || students.length === 0) return false
  return Boolean(await Enrollment.exists({ class: { $in: classes }, student: { $in: students }, status: 'active' }))
}

/** Map of classId -> student ids with the given status, ordered by join time. */
export async function getRosterMap(classIds, { status = 'active' } = {}) {
  const ids = toArray(classIds)
  const map = new Map(ids.map(id => [idOf(id), []]))
  if (ids.length === 0) return map
  const rows = await Enrollment.find({ class: { $in: ids }, status })
    .select('class student')
    .sort({ joinedAt: 1, requestedAt: 1, createdAt: 1 })
    .lean()
  for (const row of rows || []) {
    const key = idOf(row.class)
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(row.student)
  }
  return map
}

/** Distinct students in a teacher's active classes (their quota usage). */
export async function getTeacherActiveStudentIds(teacherId) {
  const classIds = await Class.distinct('_id', { teacher: teacherId, status: 'active' })
  return getActiveStudentIds(classIds)
}

const toPlain = cls => (typeof cls?.toObject === 'function' ? cls.toObject() : { ...cls })

/**
 * Adds `students` (and optionally `pendingStudents`) plus `studentCount` to
 * class objects, so API responses keep their shape while the roster lives in
 * Enrollment. `populate` is a User select string; without it ids are attached.
 */
export async function attachRoster(classes, { populate = null, pending = false, pendingPopulate = populate } = {}) {
  const single = !Array.isArray(classes)
  const list = toArray(classes)
  if (list.length === 0) return single ? null : []
  const classIds = list.map(c => c._id)
  const [activeMap, pendingMap] = await Promise.all([
    getRosterMap(classIds, { status: 'active' }),
    pending ? getRosterMap(classIds, { status: 'pending' }) : Promise.resolve(new Map()),
  ])

  const loadUsers = async (map, select) => {
    if (!select) return null
    const ids = [...new Set([...map.values()].flat().map(String))]
    if (ids.length === 0) return new Map()
    const users = await User.find({ _id: { $in: ids } }).select(select).lean()
    return new Map((users || []).map(u => [String(u._id), u]))
  }
  const [activeUsers, pendingUsers] = await Promise.all([
    loadUsers(activeMap, populate),
    pending ? loadUsers(pendingMap, pendingPopulate) : Promise.resolve(null),
  ])
  const resolve = (ids, users) => (users ? ids.map(id => users.get(String(id))).filter(Boolean) : ids)

  const result = list.map(cls => {
    const obj = toPlain(cls)
    const key = idOf(cls._id)
    obj.students = resolve(activeMap.get(key) || [], activeUsers)
    obj.studentCount = (activeMap.get(key) || []).length
    if (pending) obj.pendingStudents = resolve(pendingMap.get(key) || [], pendingUsers)
    return obj
  })
  return single ? result[0] : result
}

// ── Writes ────────────────────────────────────────────────────────────────

/**
 * Records a join request. Returns `false` if a concurrent write already made
 * the student an `active` member (avoiding an unhandled E11000 duplicate key).
 */
export async function requestJoin(classId, studentId) {
  const now = new Date()
  try {
    await Enrollment.updateOne(
      { class: classId, student: studentId, status: { $ne: 'active' } },
      { $set: { status: 'pending', requestedAt: now, removedAt: null } },
      { upsert: true },
    )
    return true
  } catch (error) {
    if (error?.code !== 11000) throw error
    return false
  }
}

/** Makes the student an active member, from nothing, pending or removed. */
export async function enroll(classId, studentId, { approvedBy = null, session } = {}) {
  const now = new Date()
  await Enrollment.updateOne(
    { class: classId, student: studentId },
    { $set: { status: 'active', joinedAt: now, removedAt: null, approvedBy } },
    { upsert: true, ...sessionOpts(session) },
  )
}

/** Turns a pending request into `removed`. Returns false when none existed. */
export async function rejectRequest(classId, studentId) {
  const result = await Enrollment.updateOne(
    { class: classId, student: studentId, status: 'pending' },
    { $set: { status: 'removed', removedAt: new Date() } },
  )
  return (result?.modifiedCount ?? result?.nModified ?? 0) > 0
}

/**
 * Ends membership (active or pending) of a student in the given classes.
 * Returns how many rows changed.
 */
export async function withdraw(classIds, studentId, { statuses = ['active', 'pending'], session } = {}) {
  const ids = toArray(classIds)
  if (ids.length === 0) return 0
  const result = await Enrollment.updateMany(
    { class: { $in: ids }, student: studentId, status: { $in: statuses } },
    { $set: { status: 'removed', removedAt: new Date() } },
    sessionOpts(session),
  )
  return result?.modifiedCount ?? result?.nModified ?? 0
}

/** Ends every membership and request of a student (role change, deletion). */
export async function withdrawEverywhere(studentId) {
  const result = await Enrollment.updateMany(
    { student: studentId, status: { $in: ['active', 'pending'] } },
    { $set: { status: 'removed', removedAt: new Date() } },
  )
  return result?.modifiedCount ?? result?.nModified ?? 0
}

/** True when the user has an active membership or pending request anywhere. */
export async function hasAnyMembership(studentId) {
  return Boolean(await Enrollment.exists({ student: studentId, status: { $in: ['active', 'pending'] } }))
}

/** Removes the rows of a deleted class. */
export async function deleteClassEnrollments(classId) {
  await Enrollment.deleteMany({ class: classId })
}
