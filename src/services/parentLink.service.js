import ParentStudentLink from '../models/ParentStudentLink.js'
import User from '../models/User.js'
import { userIdsWithGrantedRole } from './rbac.service.js'

const toId = ref => String(ref?._id ?? ref ?? '')
const uniqueIds = refs => [...new Set(refs.map(toId).filter(id => id && id !== 'undefined'))]

/**
 * ParentStudentLink is the only record of who is linked to whom. These
 * readers replace the old User.children / User.parents arrays, which could
 * drift from the link rows and keep granting access after a revoke.
 */
export async function getActiveChildIds(parentId) {
  if (!parentId) return []
  const links = await ParentStudentLink.find({ parent: parentId, status: 'active' }).select('student').lean()
  return uniqueIds((links || []).map(link => link.student))
}

export async function getActiveParentIds(studentId) {
  if (!studentId) return []
  const links = await ParentStudentLink.find({ student: studentId, status: 'active' }).select('parent').lean()
  return uniqueIds((links || []).map(link => link.parent))
}

export async function hasActiveParentStudentLink(userId) {
  if (!userId) return false
  return Boolean(await ParentStudentLink.exists({
    $or: [{ parent: userId }, { student: userId }],
    status: 'active',
  }))
}

export const LINKED_CHILD_FIELDS = 'name email avatar englishLevel'

async function studentFilterForIds(ids) {
  const granted = await userIdsWithGrantedRole(['student'])
  const grantedSet = new Set(granted.map(String))
  const grantedMatches = ids.filter(id => grantedSet.has(String(id)))
  return grantedMatches.length > 0
    ? { _id: { $in: ids }, $or: [{ role: 'student' }, { _id: { $in: grantedMatches } }] }
    : { _id: { $in: ids }, role: 'student' }
}

/**
 * Child summaries for a parent, in the shape the client used to receive from
 * populate('children'). Only active links count.
 */
export async function getLinkedChildren(parentId, fields = LINKED_CHILD_FIELDS) {
  const ids = await getActiveChildIds(parentId)
  if (ids.length === 0) return []
  const rows = await User.find(await studentFilterForIds(ids)).select(fields).lean()
  const byId = new Map((rows || []).map(row => [toId(row), row]))
  return ids.map(id => byId.get(id)).filter(Boolean)
}

/**
 * Adds `children` to plain parent objects in one query pair, so list
 * endpoints do not issue one lookup per row.
 */
export async function attachLinkedChildren(users, fields = 'name email') {
  const grantedParents = new Set((await userIdsWithGrantedRole(['parent'])).map(String))
  const isParentUser = (user) => Boolean(user && (user.role === 'parent' || grantedParents.has(toId(user))))
  const parents = (users || []).filter(isParentUser)
  for (const user of users || []) {
    if (isParentUser(user)) user.children = []
  }
  if (parents.length === 0) return users
  const links = await ParentStudentLink.find({
    parent: { $in: parents.map(user => user._id) },
    status: 'active',
  }).select('parent student').lean()
  const studentIds = uniqueIds((links || []).map(link => link.student))
  const students = studentIds.length
    ? await User.find(await studentFilterForIds(studentIds)).select(fields).lean()
    : []
  const studentById = new Map((students || []).map(row => [toId(row), row]))
  const parentById = new Map(parents.map(user => [toId(user), user]))
  for (const link of links || []) {
    const parent = parentById.get(toId(link.parent))
    const student = studentById.get(toId(link.student))
    if (parent && student && !parent.children.some(child => toId(child) === toId(student))) {
      parent.children.push(student)
    }
  }
  return users
}

/**
 * Activate a parent-student link in an idempotent way.
 *
 * The link flow can be reached from two directions at the same time:
 *  - a parent submits a one-time code (POST /api/parent/link)
 *  - a student approves a pending parent verification request
 *
 * Both paths must tolerate a concurrent insert of the same
 * (parent, student) pair. The unique index is the final arbiter; when it
 * rejects the duplicate we re-read the winner and activate that row instead
 * of failing the request with a 500.
 */
export async function activateParentStudentLink({ parentId, studentId, relationship }) {
  const applyActiveState = async (link) => {
    if (relationship) link.relationship = relationship
    link.status = 'active'
    link.linkedAt = new Date()
    link.revokedAt = null
    link.revokedBy = null
    await link.save()
    return link
  }

  let link = await ParentStudentLink.findOne({ parent: parentId, student: studentId })

  if (link) {
    await applyActiveState(link)
  } else {
    try {
      link = await ParentStudentLink.create({
        parent: parentId,
        student: studentId,
        relationship: relationship || 'guardian',
      })
    } catch (error) {
      if (error.code !== 11000) throw error
      link = await ParentStudentLink.findOne({ parent: parentId, student: studentId })
      if (!link) throw error
      await applyActiveState(link)
    }
  }

  return link
}

export default {
  activateParentStudentLink,
  getActiveChildIds,
  getActiveParentIds,
  hasActiveParentStudentLink,
  getLinkedChildren,
  attachLinkedChildren,
}
