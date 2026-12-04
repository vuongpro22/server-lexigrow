import User from '../models/User.js'
import Class from '../models/Class.js'
import { attachRoster, studentClassFilter } from './enrollment.service.js'
import { getUserRoleCodes } from './rbac.service.js'
import Subscription from '../models/Subscription.js'
import SubscriptionPlan from '../models/SubscriptionPlan.js'
import { getTeacherStudentQuota } from './studentQuota.service.js'
import { findBestActiveSubscription, isBetterEffectiveTier } from '../utils/subscriptionTier.js'
import { dayBoundary } from '../utils/learning.js'
import { FREE_TEACHER_MAX_CLASSES, FREE_TEACHER_MAX_STUDENTS } from '../constants/teacherQuota.js'

const planLimit = (plan, fallback) => Number.isFinite(plan?.dailyAiEssayLimit)
  ? plan.dailyAiEssayLimit
  : fallback
const isBetterTier = isBetterEffectiveTier
const classOrder = (a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0)
  || String(a._id).localeCompare(String(b._id))
const timezoneDayStart = (now, timezone = 'Asia/Ho_Chi_Minh') => dayBoundary(now, 0, timezone)
export { timezoneDayStart }

const getPlanForSubscription = async (subscription, targetRole) => {
  const planId = subscription.plan?._id || subscription.plan
  if (planId) {
    const plan = await SubscriptionPlan.findOne({ _id: planId, targetRole })
    if (plan) return plan
  }

  return subscription.planSlug
    ? SubscriptionPlan.findOne({ slug: subscription.planSlug, targetRole })
    : null
}

const toPersonalTier = (subscription, plan) => {
  const dailyLimit = planLimit(plan, subscription.tier === 'plus' ? 15 : 9999)
  return {
    tier: subscription.tier,
    source: 'personal_subscription',
    subscription,
    planName: plan?.name || `${subscription.tier.toUpperCase()} Plan`,
    dailyAiEssayLimit: dailyLimit,
    maxClasses: plan?.maxClasses ?? 1,
    isUnlimitedAi: dailyLimit === -1 || dailyLimit >= 9999,
    features: plan?.features || [],
    expiresAt: subscription.endDate,
  }
}

const toSponsoredTier = (cls, subscription, plan, limit) => {
  const dailyLimit = planLimit(plan, subscription.tier === 'plus' ? 15 : 9999)
  return {
    tier: subscription.tier,
    source: 'teacher_sponsored',
    sponsoredByTeacher: {
      _id: cls.teacher._id,
      name: cls.teacher.name,
      email: cls.teacher.email,
      className: cls.name,
    },
    // planName kept for backward-compat; frontend should use sponsoredByTeacher.name + t()
    planName: `${cls.teacher.name} (${subscription.tier.toUpperCase()})`,
    dailyAiEssayLimit: dailyLimit,
    isUnlimitedAi: dailyLimit === -1 || dailyLimit >= 9999,
    features: [],
    expiresAt: subscription.endDate,
    maxSponsoredStudents: limit,
    maxClasses: plan?.maxClasses ?? 1,
  }
}

const isWithinTeacherCapacity = (studentId, classes, limit) => {
  const designated = []
  const seen = new Set()
  const max = Math.max(0, limit)

  // Classes and their students arrive in enrolment order from the caller.
  // Keep that order so the students shown in the teacher sponsorship panel are
  // exactly the students who receive sponsorship; never re-sort by ObjectId,
  // which would let a newly enrolled student displace an existing one.
  for (const cls of classes) {
    for (const student of cls.students || []) {
      const id = String(student)
      if (seen.has(id)) continue
      seen.add(id)
      if (designated.length < max) designated.push(id)
    }
  }

  return designated.includes(String(studentId))
}

export async function getUserEffectiveTier(userOrId, { targetRole: requestedRole } = {}) {
  const userId = typeof userOrId === 'object' ? userOrId._id || userOrId.id : userOrId
  const user = typeof userOrId === 'object' && userOrId.role ? userOrId : await User.findById(userId)
  if (!user) {
    return {
      tier: 'free',
      source: 'default',
      dailyAiEssayLimit: 3,
      isUnlimitedAi: false,
      features: ['3 bài chấm AI/ngày', 'Tham gia 1 lớp học', '3 bộ từ vựng cơ bản'],
    }
  }

  const roles = await getUserRoleCodes(user)
  const validRequestedRole = requestedRole === 'student' || requestedRole === 'teacher' ? requestedRole : null
  const candidateRoles = validRequestedRole
    ? [validRequestedRole]
    : ['student', 'teacher'].filter(r => roles.includes(r))
  const fallbackTargetRole = validRequestedRole
    || ((user.role === 'student' || user.role === 'teacher')
      ? user.role
      : (candidateRoles[0] || user.role))

  const now = new Date()
  const targetRoleFilter = candidateRoles.length > 1
    ? { $in: candidateRoles }
    : (candidateRoles[0] || fallbackTargetRole)
  const directSub = await findBestActiveSubscription(Subscription, {
    user: user._id,
    targetRole: targetRoleFilter,
    status: 'active',
    startDate: { $lte: now },
    endDate: { $gte: now },
  })
  const directRole = directSub?.targetRole || fallbackTargetRole
  let effectiveTier = directSub
    ? toPersonalTier(directSub, await getPlanForSubscription(directSub, directRole))
    : null

  const includeStudentSponsorship = roles.includes('student') && (!validRequestedRole || validRequestedRole === 'student')
  if (includeStudentSponsorship) {
    const enrolledClasses = (await Class.find(
      await studentClassFilter(user._id, { status: 'active' })
    ).populate('teacher', 'name email accountStatus')).sort(classOrder)
    for (const cls of enrolledClasses) {
      if (!cls.teacher || (cls.teacher.accountStatus && cls.teacher.accountStatus !== 'active')) continue
      const { subscription: teacherSub, limit } = await getTeacherStudentQuota(cls.teacher._id)
      if (!teacherSub) continue
      const allTeacherClasses = await attachRoster(await Class.find({
        teacher: cls.teacher._id,
        status: 'active',
      }).sort({ createdAt: 1, _id: 1 }))
      if (!isWithinTeacherCapacity(user._id, allTeacherClasses, limit)) continue
      const teacherPlan = await getPlanForSubscription(teacherSub, 'teacher')
      const candidate = toSponsoredTier(cls, teacherSub, teacherPlan, limit)
      if (isBetterTier(candidate, effectiveTier)) effectiveTier = candidate
    }
  }

  if (effectiveTier) return effectiveTier
  const freePlan = await SubscriptionPlan.findOne({ targetRole: fallbackTargetRole, tier: 'free', isActive: true })
  const freeLimit = planLimit(freePlan, 3)
  return {
    tier: 'free',
    source: 'free',
    planName: 'Free',
    dailyAiEssayLimit: freeLimit,
    maxClasses: FREE_TEACHER_MAX_CLASSES,
    ...(roles.includes('teacher') && (!validRequestedRole || validRequestedRole === 'teacher')
      ? { maxSponsoredStudents: FREE_TEACHER_MAX_STUDENTS }
      : {}),
    isUnlimitedAi: freeLimit === -1 || freeLimit >= 9999,
    features: [],
  }
}

export async function checkDailyEssayQuota(userOrId) {
  const { checkDailyEssayQuota: checkQuota } = await import('./aiQuota.service.js')
  return checkQuota(userOrId)
}

export async function consumeDailyEssayQuota(userOrId, options) {
  const { consumeDailyEssayQuota: consumeQuota } = await import('./aiQuota.service.js')
  return consumeQuota(userOrId, options)
}
