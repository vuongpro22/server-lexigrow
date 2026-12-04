import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import mongoose from 'mongoose'

vi.mock('../src/services/socket.service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getIO: () => ({ to: () => ({ emit: vi.fn() }) }),
  sendNotificationToUser: vi.fn(),
}))
import { MongoMemoryServer } from 'mongodb-memory-server'
import User from '../src/models/User.js'
import Class from '../src/models/Class.js'
import Essay from '../src/models/Essay.js'
import ParentStudentLink from '../src/models/ParentStudentLink.js'
import { ensureRbacCatalog, grantRole } from '../src/services/rbac.service.js'
import { enroll } from '../src/services/enrollment.service.js'
import { requirePermission } from '../src/middleware/auth.middleware.js'
import { getClassLeaderboard } from '../src/controllers/teacher.controller.js'
import { requestRevision } from '../src/controllers/essay.controller.js'
import { getChildSubscription, getTeacherSponsorshipStatus } from '../src/controllers/payment.controller.js'

// Controllers behind requirePermission() must honour the same UserRole grants
// the middleware honours, and must not widen what a grant-holder can see.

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

const makeUser = (role, email) => User.create({
  name: role, email, password: 'password1', role, accountStatus: 'active',
})

// Runs an asyncHandler-wrapped handler and resolves once it answered or failed.
const run = (handler, req) => new Promise((resolve) => {
  const out = {}
  const res = {
    status(code) { out.status = code; return this },
    json(body) { out.body = body; resolve(out); return this },
  }
  handler(req, res, (err) => {
    if (err) out.error = err
    resolve(out)
  })
})

describe('controllers honour UserRole grants', () => {
  it('hides classmate ids from a teacher-primary user enrolled through a student grant', async () => {
    const owner = await makeUser('teacher', 'owner@example.test')
    const dual = await makeUser('teacher', 'dual@example.test')
    const pupil = await makeUser('student', 'pupil@example.test')
    await grantRole(dual._id, 'student')
    const cls = await Class.create({ name: 'Leaderboard', teacher: owner._id, status: 'active' })
    await enroll(cls._id, pupil._id)
    await enroll(cls._id, dual._id)

    const asMember = await run(getClassLeaderboard, { params: { id: String(cls._id) }, user: dual })
    expect(asMember.status).toBe(200)
    expect(asMember.body.data).toHaveLength(2)
    expect(asMember.body.data.every(row => !('studentId' in row))).toBe(true)

    const asOwner = await run(getClassLeaderboard, { params: { id: String(cls._id) }, user: owner })
    expect(asOwner.body.data.every(row => 'studentId' in row)).toBe(true)
  })

  it('lets a student-primary user with a teacher grant request a revision in their own class', async () => {
    const dual = await makeUser('student', 'dual-teacher@example.test')
    const pupil = await makeUser('student', 'pupil2@example.test')
    await grantRole(dual._id, 'teacher')
    const cls = await Class.create({ name: 'Revision', teacher: dual._id, status: 'active' })
    await enroll(cls._id, pupil._id)
    const essay = await Essay.create({
      student: pupil._id, class: cls._id, title: 'Essay', content: 'word '.repeat(60), status: 'submitted',
    })
    const req = { params: { id: String(essay._id) }, user: dual }

    expect((await run(requirePermission('essay:grade'), req)).error).toBeUndefined()
    const out = await run(requestRevision, req)
    expect(out.error).toBeUndefined()
    expect(out.status).toBe(200)
    expect((await Essay.findById(essay._id).lean()).status).toBe('needs_revision')
  })

  it('still refuses requestRevision for a plain student', async () => {
    const student = await makeUser('student', 'plain@example.test')
    const out = await run(requestRevision, { params: { id: String(new mongoose.Types.ObjectId()) }, user: student })
    expect(out.error?.statusCode).toBe(403)
  })

  it('lets a user with a parent grant read a linked child subscription', async () => {
    const dual = await makeUser('teacher', 'dual-parent@example.test')
    const child = await makeUser('student', 'child@example.test')
    await grantRole(dual._id, 'parent')
    await ParentStudentLink.create({ parent: dual._id, student: child._id, status: 'active' })

    const out = await run(getChildSubscription, { params: { studentId: String(child._id) }, user: dual })
    expect(out.error).toBeUndefined()
    expect(out.status).toBe(200)
  })

  it('still refuses getChildSubscription without a parent role', async () => {
    const teacher = await makeUser('teacher', 'noparent@example.test')
    const out = await run(getChildSubscription, {
      params: { studentId: String(new mongoose.Types.ObjectId()) }, user: teacher,
    })
    expect(out.error?.statusCode).toBe(403)
  })

  it('lets a user with a teacher grant read their sponsorship status', async () => {
    const dual = await makeUser('student', 'dual-sponsor@example.test')
    await grantRole(dual._id, 'teacher')

    const out = await run(getTeacherSponsorshipStatus, { user: dual })
    expect(out.error).toBeUndefined()
    expect(out.status).toBe(200)
  })

  it('still refuses getTeacherSponsorshipStatus for a plain student', async () => {
    const student = await makeUser('student', 'nosponsor@example.test')
    const out = await run(getTeacherSponsorshipStatus, { user: student })
    expect(out.error?.statusCode).toBe(403)
  })
})

describe('admin class handlers accept a granted teacher', () => {
  it('restores, reassigns and lists in getAdminUsers a class owner who holds a teacher grant', async () => {
    const { getAdminUsers, restoreClassByAdmin, updateClassByAdmin } = await import('../src/controllers/class.controller.js')
    const admin = await makeUser('admin', 'owner-admin@example.test')
    const plain = await makeUser('admin', 'plain-admin@example.test')
    const primaryTeacher = await makeUser('teacher', 'primary-teacher@example.test')
    const cls = await Class.create({ name: 'Granted', teacher: admin._id, status: 'archived', classCode: 'GRANT1' })

    const refused = await run(restoreClassByAdmin, { user: plain, params: { id: String(cls._id) } })
    expect(refused.error?.message).toMatch(/active teacher/i)

    const beforeGrantPicker = await run(getAdminUsers, { user: plain, query: { role: 'teacher' } })
    expect(beforeGrantPicker.body.data.map(u => String(u._id))).toEqual([String(primaryTeacher._id)])

    await grantRole(admin._id, 'teacher')

    const afterGrantPicker = await run(getAdminUsers, { user: plain, query: { role: 'teacher' } })
    expect(afterGrantPicker.body.data.map(u => String(u._id)).sort()).toEqual([
      String(admin._id),
      String(primaryTeacher._id),
    ].sort())

    const refusedPlain = await run(updateClassByAdmin, {
      user: plain, params: { id: String(cls._id) }, body: { teacherId: String(plain._id) },
    })
    expect(refusedPlain.error?.message).toBe('Active teacher not found')
    const kept = await run(updateClassByAdmin, {
      user: plain, params: { id: String(cls._id) }, body: { teacherId: String(admin._id), name: 'Renamed' },
    })
    expect(kept.error).toBeUndefined()
    expect((await Class.findById(cls._id).lean()).name).toBe('Renamed')
  })

  it('exposes multi-role grants in getMe and getUsers, and archives classes when deleting a granted teacher', async () => {
    const { getMe } = await import('../src/controllers/auth.controller.js')
    const { getUsers, deleteUser } = await import('../src/controllers/admin.user.controller.js')
    const { isStandaloneTransactionError } = await import('../src/utils/mongoTransaction.js')

    const admin = await makeUser('admin', 'multi-admin@example.test')
    const dualParentTeacher = await makeUser('parent', 'dual-pt@example.test')
    const child = await makeUser('student', 'dual-child@example.test')
    await grantRole(admin._id, 'teacher')
    await grantRole(admin._id, 'parent')
    await grantRole(dualParentTeacher._id, 'teacher')
    await ParentStudentLink.create({ parent: admin._id, student: child._id, status: 'active' })
    const cls = await Class.create({ name: 'Granted Teacher Class', teacher: dualParentTeacher._id, status: 'active' })

    const me = await run(getMe, { user: admin })
    expect(me.status).toBe(200)
    expect(me.body.user.role).toBe('admin')
    expect(me.body.user.roles.sort()).toEqual(['admin', 'parent', 'teacher'])
    expect(me.body.user.children).toHaveLength(1)

    const list = await run(getUsers, { user: admin, query: { page: '1', limit: '20' } })
    expect(list.status).toBe(200)
    const adminRow = list.body.data.find(u => String(u._id) === String(admin._id))
    expect(adminRow.grantedRoles.sort()).toEqual(['parent', 'teacher'])

    const del = await run(deleteUser, { user: admin, params: { id: String(dualParentTeacher._id) } })
    expect(del.status).toBe(200)
    expect((await Class.findById(cls._id).lean()).status).toBe('archived')

    expect(isStandaloneTransactionError({
      code: 20,
      codeName: 'IllegalOperation',
      message: 'Transaction numbers are only allowed on a replica set member or mongos',
    })).toBe(true)
    expect(isStandaloneTransactionError({ message: 'does not support retryable writes' })).toBe(true)
    expect(isStandaloneTransactionError({
      code: 20,
      codeName: 'IllegalOperation',
      message: 'Cannot delete from a capped collection',
    })).toBe(false)
    expect(isStandaloneTransactionError({ code: 20 })).toBe(false)
    expect(isStandaloneTransactionError({ message: 'duplicate key' })).toBe(false)
  })

  it('supports granted roles in admin user filtering, manual plan grants, tier lookup, announcements, classes and parentLink', async () => {
    const { getUsers } = await import('../src/controllers/admin.user.controller.js')
    const { adminGrantSubscription } = await import('../src/controllers/admin.pricing.controller.js')
    const { getUserEffectiveTier } = await import('../src/services/tier.service.js')
    const { getPublishedAnnouncements } = await import('../src/controllers/notification.controller.js')
    const { getClasses } = await import('../src/controllers/class.controller.js')
    const { attachLinkedChildren } = await import('../src/services/parentLink.service.js')
    const SubscriptionPlan = (await import('../src/models/SubscriptionPlan.js')).default
    const Announcement = (await import('../src/models/Announcement.js')).default

    const admin = await makeUser('admin', 'granted-admin@example.test')
    const teacher = await makeUser('teacher', 'draft-owner@example.test')
    const student = await makeUser('student', 'linked-pupil@example.test')
    await grantRole(admin._id, 'teacher')
    await grantRole(admin._id, 'parent')
    await grantRole(teacher._id, 'student')
    await ParentStudentLink.create({ parent: admin._id, student: student._id, status: 'active' })

    const draftClass = await Class.create({ name: 'Draft Class', teacher: teacher._id, status: 'draft' })
    const activeClass = await Class.create({ name: 'Active Class', teacher: admin._id, status: 'active' })
    await enroll(activeClass._id, teacher._id)

    // 1. /api/admin/users?role=teacher includes admin with teacher grant
    const teachersRes = await run(getUsers, { user: admin, query: { role: 'teacher', page: '1', limit: '20' } })
    expect(teachersRes.status).toBe(200)
    expect(teachersRes.body.data.map(u => String(u._id))).toContain(String(admin._id))

    // 2. adminGrantSubscription & getUserEffectiveTier honour teacher grant on an admin user
    const teacherPlan = await SubscriptionPlan.create({
      slug: 'teacher-pro',
      name: 'Teacher Pro',
      targetRole: 'teacher',
      tier: 'pro',
      monthlyPrice: 299000,
      yearlyPrice: 2990000,
      maxSponsoredStudents: 60,
      maxClasses: 10,
      dailyAiEssayLimit: 9999,
      isActive: true,
    })
    const grantRes = await run(adminGrantSubscription, {
      user: admin,
      body: { userId: String(admin._id), planSlug: teacherPlan.slug, durationDays: 30 },
      get: () => '',
    })
    expect(grantRes.error).toBeUndefined()
    expect(grantRes.status).toBe(201)

    const effectiveTier = await getUserEffectiveTier(admin)
    expect(effectiveTier.tier).toBe('pro')
    expect(effectiveTier.maxClasses).toBe(10)
    expect(effectiveTier.subscription?.maxSponsoredStudents).toBe(60)

    // 3. getPublishedAnnouncements includes teacher-audience items for admin with teacher grant
    await Announcement.create({
      title: 'Teacher Notice',
      body: 'Body',
      audience: 'teacher',
      status: 'published',
      createdBy: admin._id,
    })
    const annRes = await run(getPublishedAnnouncements, { user: admin })
    expect(annRes.status).toBe(200)
    expect(annRes.body.data.some(a => a.title === 'Teacher Notice')).toBe(true)

    // 4. getClasses returns both taught and enrolled classes for teacher with student grant
    const clsRes = await run(getClasses, { user: teacher, query: {} })
    expect(clsRes.status).toBe(200)
    const ids = clsRes.body.data.map(c => String(c._id))
    expect(ids).toContain(String(draftClass._id))
    expect(ids).toContain(String(activeClass._id))

    // 5. attachLinkedChildren populates children for user with parent grant
    const attached = await attachLinkedChildren([{ _id: admin._id, role: 'admin' }])
    expect(attached[0].children).toHaveLength(1)
    expect(String(attached[0].children[0]._id)).toBe(String(student._id))
  })

  it('supports student grants in linkChild, getChildSubscription, addStudent, forceEnrollStudent, transferStudent and runEarlyWarningScan', async () => {
    const { addStudent, forceEnrollStudent, transferStudent } = await import('../src/controllers/class.controller.js')
    const { createChildLinkCode, linkChild } = await import('../src/controllers/parent.controller.js')
    const { runEarlyWarningScan } = await import('../src/services/earlyWarning.service.js')
    const { isEnrolled } = await import('../src/services/enrollment.service.js')
    const SubscriptionPlan = (await import('../src/models/SubscriptionPlan.js')).default
    const Subscription = (await import('../src/models/Subscription.js')).default

    const admin = await makeUser('admin', 'student-grant-admin@example.test')
    const parent = await makeUser('parent', 'student-grant-parent@example.test')
    const teacher = await makeUser('teacher', 'student-grant-teacher@example.test')
    const plainTeacher = await makeUser('teacher', 'plain-teacher-no-student@example.test')
    const grantedStudent = await makeUser('teacher', 'granted-student@example.test')
    await grantRole(grantedStudent._id, 'student')

    const plan = await SubscriptionPlan.create({
      slug: 'teacher-pro-student-grant',
      name: 'Teacher Pro',
      targetRole: 'teacher',
      tier: 'pro',
      monthlyPrice: 299000,
      yearlyPrice: 2990000,
      maxSponsoredStudents: 30,
      maxClasses: 10,
      dailyAiEssayLimit: 9999,
      isActive: true,
    })
    await Subscription.create({
      user: teacher._id,
      plan: plan._id,
      planSlug: plan.slug,
      targetRole: 'teacher',
      tier: 'pro',
      billingCycle: 'monthly',
      amountPaid: 299000,
      orderCode: 88001,
      status: 'active',
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 30 * 86400000),
      maxSponsoredStudents: 30,
      maxClasses: 10,
    })

    // 1. linkChild (initial link + idempotent retry) accepts a granted student
    const genRes = await run(createChildLinkCode, { user: grantedStudent })
    expect(genRes.error).toBeUndefined()
    expect(genRes.status).toBe(201)
    const linkCode = genRes.body.data.code

    const firstLink = await run(linkChild, {
      user: parent,
      body: { linkCode, relationship: 'mother' },
    })
    expect(firstLink.error).toBeUndefined()
    expect(firstLink.status).toBe(200)
    expect(String(firstLink.body.data.student._id)).toBe(String(grantedStudent._id))

    const retryLink = await run(linkChild, {
      user: parent,
      body: { linkCode, relationship: 'mother' },
    })
    expect(retryLink.error).toBeUndefined()
    expect(retryLink.status).toBe(200)
    expect(String(retryLink.body.data.student._id)).toBe(String(grantedStudent._id))

    // 2. getChildSubscription accepts a linked granted student
    const childSub = await run(getChildSubscription, {
      user: parent,
      params: { studentId: String(grantedStudent._id) },
    })
    expect(childSub.error).toBeUndefined()
    expect(childSub.status).toBe(200)
    expect(String(childSub.body.data.child._id)).toBe(String(grantedStudent._id))

    // 3. addStudent by email accepts a granted student and rejects a plain teacher
    const classA = await Class.create({ name: 'Class A', teacher: teacher._id, status: 'active' })
    const classB = await Class.create({ name: 'Class B', teacher: teacher._id, status: 'active' })
    const classC = await Class.create({ name: 'Class C', teacher: teacher._id, status: 'active' })

    const addRefused = await run(addStudent, {
      user: teacher,
      params: { id: String(classA._id) },
      body: { email: plainTeacher.email },
    })
    expect(addRefused.error?.statusCode).toBe(404)

    const addOk = await run(addStudent, {
      user: teacher,
      params: { id: String(classA._id) },
      body: { email: grantedStudent.email },
    })
    expect(addOk.error).toBeUndefined()
    expect(addOk.status).toBe(200)
    expect(await isEnrolled(classA._id, grantedStudent._id)).toBe(true)

    // 4. transferStudent accepts a granted student and rejects a plain teacher
    const transferRefused = await run(transferStudent, {
      user: admin,
      body: { studentId: String(plainTeacher._id), fromClassId: String(classA._id), toClassId: String(classB._id) },
    })
    expect(transferRefused.error?.statusCode).toBe(404)

    const transferOk = await run(transferStudent, {
      user: admin,
      body: { studentId: String(grantedStudent._id), fromClassId: String(classA._id), toClassId: String(classB._id) },
    })
    expect(transferOk.error).toBeUndefined()
    expect(transferOk.status).toBe(200)
    expect(await isEnrolled(classA._id, grantedStudent._id)).toBe(false)
    expect(await isEnrolled(classB._id, grantedStudent._id)).toBe(true)

    // 5. forceEnrollStudent accepts a granted student and rejects a plain teacher
    const forceRefused = await run(forceEnrollStudent, {
      user: admin,
      params: { id: String(classC._id) },
      body: { studentId: String(plainTeacher._id) },
    })
    expect(forceRefused.error?.statusCode).toBe(404)

    const forceOk = await run(forceEnrollStudent, {
      user: admin,
      params: { id: String(classC._id) },
      body: { studentId: String(grantedStudent._id) },
    })
    expect(forceOk.error).toBeUndefined()
    expect(forceOk.status).toBe(200)
    expect(await isEnrolled(classC._id, grantedStudent._id)).toBe(true)

    // 6. runEarlyWarningScan scans granted students (only 1 student in this test DB)
    const scanSummary = await runEarlyWarningScan()
    expect(scanSummary.scanned).toBe(1)
    expect(scanSummary.failed).toBe(0)
  })

  it('supports grants in essayVisibilityFilter, chat admin endpoints, learningSetLibraryFilter, getRoundCounts and sendStudentVerification', async () => {
    const { essayVisibilityFilter, resolveChatRoom } = await import('../src/utils/essayAccess.js')
    const { getChatRooms, markRoomRead } = await import('../src/controllers/chat.controller.js')
    const { learningSetLibraryFilter } = await import('../src/middleware/entitlement.middleware.js')
    const { getRoundCounts } = await import('../src/controllers/learningHistory.controller.js')
    const { sendStudentVerification } = await import('../src/controllers/admin.user.controller.js')
    const ChatMessage = (await import('../src/models/ChatMessage.js')).default
    const LearningSession = (await import('../src/models/LearningSession.js')).default

    const teacherWithStudent = await makeUser('teacher', 'essay-ts@example.test')
    const studentWithTeacher = await makeUser('student', 'essay-st@example.test')
    const grantedAdmin = await makeUser('teacher', 'granted-admin-chat@example.test')
    const adminWithStudent = await makeUser('admin', 'admin-with-student@example.test')
    const pendingParent = await User.create({
      name: 'Pending Parent',
      email: 'pending-parent-verify@example.test',
      password: 'password1',
      role: 'parent',
      accountStatus: 'pending_approval',
    })
    await grantRole(teacherWithStudent._id, 'student')
    await grantRole(studentWithTeacher._id, 'teacher')
    await grantRole(grantedAdmin._id, 'admin')
    await grantRole(adminWithStudent._id, 'student')

    // 1. essayVisibilityFilter combines granted roles
    const teacherNoClassVis = await essayVisibilityFilter(teacherWithStudent)
    expect(teacherNoClassVis).toEqual({ student: teacherWithStudent._id })

    const ownedClass = await Class.create({ name: 'Owned', teacher: studentWithTeacher._id, status: 'active' })
    const dualVis = await essayVisibilityFilter(studentWithTeacher)
    expect(dualVis.$or).toEqual(expect.arrayContaining([
      { student: studentWithTeacher._id },
      expect.objectContaining({ $or: expect.arrayContaining([{ class: { $in: [ownedClass._id] } }]) }),
    ]))
    expect(await essayVisibilityFilter(grantedAdmin)).toEqual({})

    // 2. chat admin endpoints & resolveChatRoom recognise admin grant
    expect(resolveChatRoom(grantedAdmin, 'support', true)).toBe('support')
    await ChatMessage.create({
      sender: studentWithTeacher._id,
      room: `user:${studentWithTeacher._id}`,
      content: 'Need help',
      isRead: false,
    })
    const roomsRes = await run(getChatRooms, { user: grantedAdmin, query: {} })
    expect(roomsRes.error).toBeUndefined()
    expect(roomsRes.status).toBe(200)
    expect(roomsRes.body.data.some(r => r.room === `user:${studentWithTeacher._id}`)).toBe(true)

    const readRes = await run(markRoomRead, {
      user: grantedAdmin,
      params: { room: `user:${studentWithTeacher._id}` },
    })
    expect(readRes.error).toBeUndefined()
    expect(readRes.status).toBe(200)
    expect(readRes.body.modifiedCount).toBe(1)

    // 3. learningSetLibraryFilter & getRoundCounts honour admin + student grants
    expect(await learningSetLibraryFilter({ user: grantedAdmin })).toEqual({ status: 'published' })

    await LearningSession.create({
      student: studentWithTeacher._id,
      learningSetSlug: 'daily-life',
      status: 'completed',
      targetWords: [{ word: 'routine' }],
    })
    const adminOnlyCounts = await run(getRoundCounts, { user: grantedAdmin })
    expect(adminOnlyCounts.body.data.counts['daily-life']).toBe(1)
    const adminStudentCounts = await run(getRoundCounts, { user: adminWithStudent })
    expect(adminStudentCounts.body.data.counts['daily-life']).toBeUndefined()

    // 4. sendStudentVerification accepts a child holding a student grant
    await ParentStudentLink.create({ parent: pendingParent._id, student: teacherWithStudent._id, status: 'active' })
    const verifyRes = await run(sendStudentVerification, {
      user: adminWithStudent,
      params: { id: String(pendingParent._id) },
      body: { childId: String(teacherWithStudent._id) },
    })
    expect(verifyRes.error).toBeUndefined()
    expect(verifyRes.status).toBe(200)
  })

  it('checks role-scoped tier on downgrade, allows granted-student explicit self progress, and keyset-paginates early warning scan', async () => {
    const { getUserEffectiveTier } = await import('../src/services/tier.service.js')
    const { createPayment } = await import('../src/controllers/payment.controller.js')
    const { getStreak } = await import('../src/controllers/progress.controller.js')
    const { runEarlyWarningScan } = await import('../src/services/earlyWarning.service.js')
    const SubscriptionPlan = (await import('../src/models/SubscriptionPlan.js')).default
    const Subscription = (await import('../src/models/Subscription.js')).default
    const UserRole = (await import('../src/models/UserRole.js')).default

    // 1. student-primary + teacher-grant with active Teacher Pro cannot buy Teacher Plus
    const dualStudentTeacher = await makeUser('student', 'dual-st-tier@example.test')
    await grantRole(dualStudentTeacher._id, 'teacher')

    const teacherPlus = await SubscriptionPlan.create({
      slug: 'teacher-plus-check',
      name: 'Teacher Plus',
      targetRole: 'teacher',
      tier: 'plus',
      monthlyPrice: 149000,
      yearlyPrice: 1490000,
      maxSponsoredStudents: 15,
      maxClasses: 3,
      dailyAiEssayLimit: 50,
      isActive: true,
    })
    const teacherPro = await SubscriptionPlan.create({
      slug: 'teacher-pro-check',
      name: 'Teacher Pro',
      targetRole: 'teacher',
      tier: 'pro',
      monthlyPrice: 299000,
      yearlyPrice: 2990000,
      maxSponsoredStudents: 60,
      maxClasses: 10,
      dailyAiEssayLimit: 9999,
      isActive: true,
    })
    await Subscription.create({
      user: dualStudentTeacher._id,
      plan: teacherPro._id,
      planSlug: teacherPro.slug,
      targetRole: 'teacher',
      tier: 'pro',
      billingCycle: 'monthly',
      amountPaid: 299000,
      orderCode: 99001,
      status: 'active',
      startDate: new Date(Date.now() - 86400000),
      endDate: new Date(Date.now() + 30 * 86400000),
      maxSponsoredStudents: 60,
      maxClasses: 10,
    })

    expect((await getUserEffectiveTier(dualStudentTeacher)).tier).toBe('pro')
    expect((await getUserEffectiveTier(dualStudentTeacher, { targetRole: 'teacher' })).tier).toBe('pro')
    expect((await getUserEffectiveTier(dualStudentTeacher, { targetRole: 'student' })).tier).toBe('free')

    const downgradeRes = await run(createPayment, {
      user: dualStudentTeacher,
      body: { planSlug: teacherPlus.slug, billingCycle: 'monthly' },
      headers: {},
      get: () => '',
    })
    expect(downgradeRes.error?.statusCode).toBe(400)
    expect(downgradeRes.error?.code).toBe('PLAN_NOT_AN_UPGRADE')

    // 2. teacher-primary + student-grant can view own progress when passing explicit studentId
    const dualTeacherStudent = await makeUser('teacher', 'dual-ts-progress@example.test')
    const strangerStudent = await makeUser('student', 'stranger-progress@example.test')
    await grantRole(dualTeacherStudent._id, 'student')

    const selfProgressRes = await run(getStreak, {
      user: dualTeacherStudent,
      query: { studentId: String(dualTeacherStudent._id) },
    })
    expect(selfProgressRes.error).toBeUndefined()
    expect(selfProgressRes.status).toBe(200)

    const strangerProgressRes = await run(getStreak, {
      user: dualTeacherStudent,
      query: { studentId: String(strangerStudent._id) },
    })
    expect(strangerProgressRes.error?.statusCode).toBe(403)

    // 3. runEarlyWarningScan keyset-paginates UserRole without materializing UserRole.distinct
    await makeUser('teacher', 'plain-teacher-scan@example.test')
    const distinctSpy = vi.spyOn(UserRole, 'distinct')
    try {
      // 3 active students in DB: dualStudentTeacher (primary), strangerStudent (primary), dualTeacherStudent (grant)
      const summary = await runEarlyWarningScan({ batchSize: 2 })
      expect(summary.scanned).toBe(3)
      expect(summary.failed).toBe(0)
      expect(distinctSpy).not.toHaveBeenCalled()
    } finally {
      distinctSpy.mockRestore()
    }
  })
})
