import SubscriptionPlan from '../models/SubscriptionPlan.js'
import Subscription from '../models/Subscription.js'
import PaymentTransaction from '../models/PaymentTransaction.js'
import Class from '../models/Class.js'
import { attachRoster } from '../services/enrollment.service.js'
import User from '../models/User.js'
import ParentStudentLink from '../models/ParentStudentLink.js'
import ErrorResponse from '../utils/ErrorResponse.js'
import asyncHandler from '../utils/asyncHandler.js'
import { createPayOSPaymentLink, getPayOSPaymentInfo, verifyPayOSWebhookData } from '../services/payos.service.js'
import { createManyNotifications } from '../services/notification.service.js'
import { getUserEffectiveTier } from '../services/tier.service.js'
import { logAction } from '../utils/auditLogger.js'
import mongoose from 'mongoose'
import { isKnownStandaloneTopology, isStandaloneTransactionError } from '../utils/mongoTransaction.js'
import { renewalEndDate } from '../utils/subscriptionDates.js'
import { findBestActiveSubscription, tierRank } from '../utils/subscriptionTier.js'
import { getUserRoleCodes, userHasRole } from '../services/rbac.service.js'

// Fields safe to return to the payer/beneficiary. In particular the PayOS
// webhook payload can contain the payer's bank account details and must never
// leave the server through a user-facing endpoint.
const PAYMENT_STATUS_FIELDS = 'orderCode status planName tier billingCycle amount createdAt paidAt user purchasedBy'

/**
 * @desc    Get all active subscription plans
 * @route   GET /api/payments/plans
 * @access  Public
 */
export const getPlans = asyncHandler(async (req, res) => {
  const { role } = req.query
  const query = { isActive: true }
  if (role && ['student', 'teacher'].includes(role)) {
    query.targetRole = role
  }

  const plans = await SubscriptionPlan.find(query).sort({ targetRole: 1, sortOrder: 1, monthlyPrice: 1 })
  res.status(200).json({ success: true, count: plans.length, data: plans })
})

/**
 * @desc    Get current user's effective subscription and tier details
 * @route   GET /api/payments/my-subscription
 * @access  Private
 */
export const getMySubscription = asyncHandler(async (req, res) => {
  const requestedRole = req.query?.role
  const options = ['student', 'teacher'].includes(requestedRole) ? { targetRole: requestedRole } : undefined
  const tierInfo = options
    ? await getUserEffectiveTier(req.user, options)
    : await getUserEffectiveTier(req.user)
  res.status(200).json({ success: true, data: tierInfo })
})

/**
 * Parents may buy a student plan for an actively linked child. The child is the
 * subscription beneficiary; the parent is the payer.
 */
async function resolvePaymentTarget(buyer, studentId) {
  const buyerRoles = await getUserRoleCodes(buyer)
  const selfRoles = buyerRoles.filter(r => r === 'student' || r === 'teacher')

  if (studentId) {
    if (!buyerRoles.includes('parent')) {
      throw new ErrorResponse('Chỉ tài khoản phụ huynh mới có thể mua gói cho học sinh khác.', 403)
    }
    if (!mongoose.isValidObjectId(studentId)) {
      throw new ErrorResponse('Học sinh không hợp lệ.', 400)
    }
    const link = await ParentStudentLink.findOne({
      parent: buyer._id,
      student: studentId,
      status: 'active',
    })
    if (!link) {
      throw new ErrorResponse('Bạn chỉ có thể mua gói cho học sinh đã liên kết.', 403)
    }
    const child = await User.findById(studentId).select('name email role accountStatus englishLevel')
    if (!child || !(await userHasRole(child, 'student'))) {
      throw new ErrorResponse('Học sinh không tồn tại.', 404)
    }
    if (child.accountStatus && child.accountStatus !== 'active') {
      throw new ErrorResponse('Tài khoản học sinh hiện không hoạt động.', 403)
    }
    return { targetUser: child, targetRole: 'student', purchasedBy: buyer._id, allowedSelfRoles: [] }
  }

  if (selfRoles.length === 0) {
    if (buyerRoles.includes('parent')) {
      throw new ErrorResponse('Vui lòng chọn học sinh cần mua gói.', 400)
    }
    throw new ErrorResponse('Tài khoản này không thể mua gói cước.', 403)
  }
  const targetRole = selfRoles.includes(buyer.role) ? buyer.role : selfRoles[0]
  return { targetUser: buyer, targetRole, purchasedBy: buyer._id, allowedSelfRoles: selfRoles }
}

/**
 * @desc    Get a linked child's current subscription
 * @route   GET /api/payments/children/:studentId/subscription
 * @access  Private (parent)
 */
export const getChildSubscription = asyncHandler(async (req, res) => {
  if (!(await userHasRole(req.user, 'parent'))) {
    throw new ErrorResponse('Chỉ phụ huynh mới có quyền xem gói của học sinh.', 403)
  }
  if (!mongoose.isValidObjectId(req.params.studentId)) {
    throw new ErrorResponse('Học sinh không hợp lệ.', 400)
  }

  const link = await ParentStudentLink.findOne({
    parent: req.user._id,
    student: req.params.studentId,
    status: 'active',
  })
  if (!link) {
    throw new ErrorResponse('Bạn chỉ có thể xem gói của học sinh đã liên kết.', 403)
  }

  const child = await User.findOne({
    _id: req.params.studentId,
  }).select('name email role englishLevel accountStatus avatar')
  if (!child || !(await userHasRole(child, 'student'))) {
    throw new ErrorResponse('Học sinh không tồn tại.', 404)
  }

  const now = new Date()
  const [tierInfo, activeSubscriptions] = await Promise.all([
    getUserEffectiveTier(child, { targetRole: 'student' }),
    Subscription.find({
      user: child._id,
      targetRole: 'student',
      status: 'active',
      startDate: { $lte: now },
      endDate: { $gte: now },
    })
      .select('tier planSlug billingCycle startDate endDate amountPaid')
      .sort({ endDate: -1 })
      .lean(),
  ])

  res.status(200).json({
    success: true,
    data: {
      child,
      tierInfo,
      activeSubscriptions,
    },
  })
})

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function normalizeHttpOrigin(value) {
  if (!value || typeof value !== 'string') return null
  try {
    const parsed = new URL(value.trim())
    if (!['http:', 'https:'].includes(parsed.protocol)) return null
    return parsed.origin
  } catch {
    return null
  }
}

function isLocalOrigin(origin) {
  try {
    return LOCAL_HOSTNAMES.has(new URL(origin).hostname.toLowerCase())
  } catch {
    return true
  }
}

function getHeader(req, name) {
  if (typeof req?.get === 'function') return req.get(name) || ''
  return req?.headers?.[name.toLowerCase()] || ''
}

export function resolveClientUrl(req) {
  const configured = normalizeHttpOrigin(process.env.CLIENT_URL)
  if (configured && !isLocalOrigin(configured)) {
    return configured
  }

  const rawHost = getHeader(req, 'host').split(',')[0].trim()
  const originHeader = normalizeHttpOrigin(getHeader(req, 'origin'))
  let requestOrigin = null

  if (originHeader) {
    try {
      const parsedOrigin = new URL(originHeader)
      if (!rawHost || parsedOrigin.host.toLowerCase() === rawHost.toLowerCase()) {
        requestOrigin = parsedOrigin.origin
      }
    } catch {
      // Ignore invalid origin
    }
  }

  if (!requestOrigin && rawHost) {
    const forwardedProto = getHeader(req, 'x-forwarded-proto').split(',')[0].trim().toLowerCase()
    const protocol = forwardedProto === 'https' || req?.protocol === 'https' ? 'https' : 'http'
    requestOrigin = normalizeHttpOrigin(`${protocol}://${rawHost}`)
  }

  if (requestOrigin && (!configured || !isLocalOrigin(requestOrigin))) {
    return requestOrigin
  }

  return configured || 'http://localhost:5173'
}

/**
 * @desc    Create a PayOS payment link for subscription
 * @route   POST /api/payments/create-payment-link
 * @access  Private
 */
export const createPayment = asyncHandler(async (req, res) => {
  const { planSlug, billingCycle = 'monthly', studentId } = req.body

  if (typeof planSlug !== 'string' || !planSlug.trim()) {
    throw new ErrorResponse('Vui lòng chọn gói cước (planSlug).', 400)
  }
  const normalizedPlanSlug = planSlug.trim()

  if (!['monthly', 'yearly'].includes(billingCycle)) {
    throw new ErrorResponse('Chu kỳ thanh toán không hợp lệ (monthly hoặc yearly).', 400)
  }

  const { targetUser, targetRole: resolvedTargetRole, purchasedBy, allowedSelfRoles } = await resolvePaymentTarget(req.user, studentId)

  const plan = await SubscriptionPlan.findOne({ slug: normalizedPlanSlug, isActive: true })
  if (!plan) {
    throw new ErrorResponse('Gói cước không tồn tại hoặc đã ngừng cung cấp.', 404)
  }

  const targetRole = allowedSelfRoles.includes(plan.targetRole) ? plan.targetRole : resolvedTargetRole

  // A plan must match the beneficiary's role, not the payer's role. This lets a
  // parent buy a Student plan for their child while still blocking teacher
  // plans from a parent account.
  if (plan.targetRole !== targetRole) {
    throw new ErrorResponse(
      targetRole === 'teacher'
        ? 'Tài khoản Giáo viên vui lòng chọn gói dành cho Giáo viên.'
        : 'Tài khoản Học sinh vui lòng chọn gói dành cho Học sinh.',
      400,
    )
  }

  const amount = Math.round(Number(billingCycle === 'yearly' ? plan.yearlyPrice : plan.monthlyPrice))
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new ErrorResponse('Gói cước miễn phí không cần thanh toán.', 400)
  }

  // Never sell a plan below the beneficiary's current effective tier: the
  // lower subscription would add no benefit and only charge the user. This
  // applies to every payer (student, teacher, or parent buying for a child).
  {
    const buyingForChild = String(targetUser._id) !== String(req.user._id)
    const currentTier = await getUserEffectiveTier(targetUser, { targetRole: plan.targetRole })
    const currentRank = tierRank(currentTier?.tier)
    const planRank = tierRank(plan.tier)
    if (planRank < currentRank) {
      throw new ErrorResponse(
        buyingForChild ? 'Gói này thấp hơn gói hiện tại của con.' : 'Gói này thấp hơn gói bạn đang sử dụng.',
        400,
        'PLAN_NOT_AN_UPGRADE',
      )
    }
    if (planRank === currentRank && currentTier?.source === 'teacher_sponsored') {
      throw new ErrorResponse(
        buyingForChild
          ? 'Con đang được giáo viên tài trợ ở gói này. Chỉ gói cao hơn mới thêm quyền lợi.'
          : 'Bạn đang được giáo viên tài trợ ở gói này. Chỉ gói cao hơn mới thêm quyền lợi.',
        400,
        'PLAN_ALREADY_SPONSORED',
      )
    }
  }

  // Generate a collision-safe orderCode: timestamp in ms (13 digits) is already within JS safe int range
  // and unique enough without DB lookup for concurrent requests
  const orderCode = Date.now() * 1000 + Math.floor(Math.random() * 1000)

  const clientUrl = resolveClientUrl(req)
  const returnUrl = `${clientUrl}/payment/success?orderCode=${orderCode}`
  const cancelUrl = `${clientUrl}/payment/cancel?orderCode=${orderCode}`

  const cycleText = billingCycle === 'yearly' ? '1 Năm' : '1 Tháng'
  const description = `${plan.tier.toUpperCase()} ${cycleText}`.substring(0, 25)

  // 1. Save PENDING transaction first — if PayOS call fails, we clean up; never create orphan links
  const transaction = await PaymentTransaction.create({
    orderCode,
    user: targetUser._id,
    purchasedBy,
    plan: plan._id,
    planSlug: plan.slug,
    planName: plan.name,
    tier: plan.tier,
    targetRole: plan.targetRole,
    billingCycle,
    amount,
    currency: 'VND',
    status: 'PENDING',
    payosPaymentLinkId: '',
    checkoutUrl: '',
    qrCode: '',
  })

  let payosResponse
  try {
    // 2. Call PayOS API after DB record exists
    payosResponse = await createPayOSPaymentLink({
      orderCode,
      amount,
      description,
      buyerName: req.user.name,
      buyerEmail: req.user.email,
      returnUrl,
      cancelUrl,
      items: [
        {
          name: `${plan.name} (${cycleText})`,
          quantity: 1,
          price: amount,
        },
      ],
    })
  } catch (payosErr) {
    // PayOS failed — remove the PENDING record to avoid orphan transactions
    await PaymentTransaction.deleteOne({ _id: transaction._id })
    throw new ErrorResponse(`PayOS error: ${payosErr.message}`, 502)
  }

  // 3. Update transaction with PayOS link details
  await PaymentTransaction.findByIdAndUpdate(transaction._id, {
    $set: {
      payosPaymentLinkId: payosResponse.paymentLinkId || '',
      checkoutUrl: payosResponse.checkoutUrl,
      qrCode: payosResponse.qrCode,
    },
  })

  await logAction(req.user._id, 'CREATE_PAYMENT_LINK', 'PaymentTransaction', transaction._id, {
    orderCode,
    amount,
    planSlug,
    billingCycle,
    beneficiaryId: targetUser._id,
  })

  res.status(200).json({
    success: true,
    data: {
      orderCode,
      amount,
      checkoutUrl: payosResponse.checkoutUrl,
      qrCode: payosResponse.qrCode,
      planName: plan.name,
      billingCycle,
      beneficiary: {
        _id: targetUser._id,
        name: targetUser.name,
      },
    },
  })
})

/**
 * Send in-app notifications after a plan is activated. For a parent purchase
 * the child receives the plan notification and the parent receives a receipt
 * notification. Failures must never roll back an already-paid subscription.
 */
async function notifySubscriptionActivated(claimed, subscription) {
  try {
    const isParentPurchase = claimed.purchasedBy
      && String(claimed.purchasedBy) !== String(claimed.user)

    const notifications = isParentPurchase
      ? [
          {
            recipient: claimed.user,
            sender: claimed.purchasedBy,
            title: 'Gói học đã được nâng cấp',
            message: `Phụ huynh đã nâng cấp gói của bạn lên ${claimed.planName}.`,
            type: 'system',
            link: '/student/dashboard',
          },
          {
            recipient: claimed.purchasedBy,
            sender: null,
            title: 'Thanh toán thành công',
            message: `Gói ${claimed.planName} đã được kích hoạt cho con.`,
            type: 'system',
            link: '/parent/plans',
          },
        ]
      : [
          {
            recipient: claimed.user,
            sender: null,
            title: 'Gói cước đã được kích hoạt',
            message: `Gói ${claimed.planName} đã được kích hoạt${subscription.endDate ? ` đến ngày ${new Date(subscription.endDate).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}` : ''}.`,
            type: 'system',
            link: claimed.targetRole === 'teacher'
              ? '/teacher/dashboard'
              : claimed.targetRole === 'parent'
                ? '/parent/plans'
                : '/student/dashboard',
          },
        ]

    await createManyNotifications(notifications)
  } catch (error) {
    console.error('[Payment] Failed to send activation notifications:', error.message)
  }
}

/**
 * @desc    PayOS Webhook handler (handles payment confirmation)
 * @route   POST /api/payments/payos-webhook
 * @access  Public (Signature Verified)
 */
export async function activatePaidTransaction(orderCodeNum, verifiedData, options = {}) {
  const source = options.source === 'RECONCILE' ? 'RECONCILE' : 'WEBHOOK'
  const existing = await PaymentTransaction.findOne({ orderCode: orderCodeNum })
  if (!existing || ['PAID', 'CANCELLED', 'EXPIRED'].includes(existing.status)) return null
  const expectedCurrency = String(existing.currency || 'VND').toUpperCase()
  if (verifiedData.currency && String(verifiedData.currency).toUpperCase() !== expectedCurrency) {
    throw new ErrorResponse('Currency mismatch', 400, 'PAYMENT_CURRENCY_MISMATCH')
  }
  if (verifiedData.amount !== undefined && Number(verifiedData.amount) !== existing.amount) {
    throw new ErrorResponse('Amount mismatch', 400, 'PAYMENT_AMOUNT_MISMATCH')
  }

  const plan = await SubscriptionPlan.findById(existing.plan)
  const durationDays = existing.billingCycle === 'yearly' ? 365 : 30
  const startDate = new Date()
  const activate = async (tx) => {
    const sessionOpt = tx ? { session: tx } : {}
    const claimSet = {
      status: 'ACTIVATING',
      paidAt: existing.paidAt || new Date(),
      activationSource: existing.activationSource || source,
    }
    if (source === 'WEBHOOK') {
      // A late webhook may arrive after reconciliation already activated the
      // order. It is still stored for audits, but the activation remains the
      // single one performed by the first successful claim.
      claimSet.webhookData = verifiedData
      claimSet.webhookReceivedAt = new Date()
    } else {
      claimSet.reconcileData = options.providerResponse || verifiedData
      claimSet.reconciledAt = new Date()
    }
    const claimed = await PaymentTransaction.findOneAndUpdate(
      { orderCode: orderCodeNum, status: { $in: ['PENDING', 'ACTIVATING'] } },
      { $set: claimSet },
      { new: true, ...sessionOpt },
    )
    if (!claimed) return null
    const priorSubscriptionQuery = Subscription.findOne({ activationTransaction: claimed._id })
    const priorSubscription = tx ? await priorSubscriptionQuery.session(tx) : await priorSubscriptionQuery
    if (priorSubscription) {
      // PAY-05: only expire previous active subscriptions of the same tier so distinct
      // active tiers stay concurrent and getUserEffectiveTier resolves the highest tier.
      await Subscription.updateMany(
        { user: claimed.user, targetRole: claimed.targetRole, tier: claimed.tier, status: 'active', _id: { $ne: priorSubscription._id } },
        { status: 'expired' },
        sessionOpt,
      )
      const markedPaid = await PaymentTransaction.updateOne(
        { _id: claimed._id, status: 'ACTIVATING' },
        { $set: { status: 'PAID' } },
        sessionOpt,
      )
      // Only the call that performs the ACTIVATING -> PAID transition owns the
      // audit log and notifications. A concurrent duplicate must return null so
      // the order is not announced twice.
      return markedPaid?.modifiedCount === 1 ? { subscription: priorSubscription, claimed } : null
    }
    const previousQuery = Subscription.findOne({
      user: claimed.user,
      targetRole: claimed.targetRole,
      tier: claimed.tier,
      status: 'active',
      endDate: { $gt: startDate },
    }).sort({ endDate: -1 })
    const previous = tx ? await previousQuery.session(tx) : await previousQuery
    const endDate = renewalEndDate(startDate, previous?.endDate, durationDays)
    const [subscription] = await Subscription.create([{
      user: claimed.user,
      plan: claimed.plan,
      planSlug: claimed.planSlug,
      targetRole: claimed.targetRole,
      tier: claimed.tier,
      billingCycle: claimed.billingCycle,
      amountPaid: claimed.amount,
      orderCode: claimed.orderCode,
      activationTransaction: claimed._id,
      startDate,
      endDate,
      status: 'active',
      maxSponsoredStudents: plan?.maxSponsoredStudents || 0,
      payosTransactionId: verifiedData.reference || '',
    }], sessionOpt)
    await Subscription.updateMany(
      { user: claimed.user, targetRole: claimed.targetRole, tier: claimed.tier, status: 'active', _id: { $ne: subscription._id } },
      { status: 'expired' },
      sessionOpt,
    )
    const markedPaid = await PaymentTransaction.updateOne(
      { _id: claimed._id, status: 'ACTIVATING' },
      { $set: { status: 'PAID' } },
      sessionOpt,
    )
    return markedPaid?.modifiedCount === 1 ? { subscription, claimed } : null
  }

  let result = null
  let session = null
  if (isKnownStandaloneTopology()) {
    try {
      result = await activate(null)
    } catch (fallbackErr) {
      if (fallbackErr.code === 11000) return null
      throw fallbackErr
    }
  } else {
    try {
      session = await mongoose.startSession()
      await session.withTransaction(async () => { result = await activate(session) })
    } catch (err) {
      if (!isStandaloneTransactionError(err)) {
        if (err.code === 11000) return null
        throw err
      }
      console.warn('[PayOS] MongoDB transaction unsupported; using resumable activation')
      try {
        result = await activate(null)
      } catch (fallbackErr) {
        if (fallbackErr.code === 11000) return null
        throw fallbackErr
      }
    } finally {
      if (session) await session.endSession()
    }
  }

  if (result) {
    const { subscription, claimed } = result
    await logAction(claimed.purchasedBy || claimed.user, 'PAYMENT_SUCCESS_ACTIVATE_SUBSCRIPTION', 'Subscription', subscription._id, {
      orderCode: claimed.orderCode,
      tier: claimed.tier,
      billingCycle: claimed.billingCycle,
      endDate: subscription.endDate,
      beneficiaryId: claimed.user,
      purchasedBy: claimed.purchasedBy || null,
      activationSource: claimed.activationSource || source,
    })
    await notifySubscriptionActivated(claimed, subscription)
  }
  return result
}

export const payosWebhook = asyncHandler(async (req, res) => {
  const webhookBody = req.body

  // 1. Verify webhook signature
  let verifiedData
  try {
    verifiedData = await verifyPayOSWebhookData(webhookBody)
  } catch (err) {
    console.error('❌ PayOS Webhook signature verification failed:', err.message)
    return res.status(400).json({ success: false, message: 'Invalid webhook signature' })
  }

  if (!verifiedData) {
    return res.status(400).json({ success: false, message: 'No webhook data' })
  }

  const { orderCode, code, desc } = verifiedData
  console.log(`🔔 PayOS Webhook received for Order: ${orderCode}, Code: ${code}, Desc: ${desc}`)

  // Code '00' indicates successful payment in PayOS
  if (code === '00') {
    const orderCodeNum = Number(orderCode)

    try {
      const result = await activatePaidTransaction(orderCodeNum, verifiedData)
      if (!result) {
        // A webhook can arrive after on-demand reconciliation already paid the
        // order. Keep the original provider payload for audits, but never
        // activate a second subscription.
        await PaymentTransaction.updateOne(
          {
            orderCode: orderCodeNum,
            status: { $in: ['ACTIVATING', 'PAID'] },
            $or: [{ webhookData: null }, { webhookData: { $exists: false } }],
          },
          { $set: { webhookData: verifiedData, webhookReceivedAt: new Date() } },
        )
        return res.status(200).json({ success: true, message: 'Already processed or unknown order' })
      }
    } catch (err) {
      if (err.code === 'PAYMENT_AMOUNT_MISMATCH') {
        console.error(`PayOS amount mismatch for order ${orderCodeNum}`)
        return res.status(400).json({ success: false, message: 'Amount mismatch' })
      }
      if (err.code === 'PAYMENT_CURRENCY_MISMATCH') {
        console.error(`PayOS currency mismatch for order ${orderCodeNum}`)
        return res.status(400).json({ success: false, message: 'Currency mismatch' })
      }
      throw err
    }
    console.log(`✅ Subscription activated for order ${orderCodeNum}`)
  }

  res.status(200).json({ success: true })
})

/**
 * @desc    Get teacher's sponsorship status (quota & list of sponsored students)
 * @route   GET /api/payments/teacher-sponsorship
 * @access  Private (Teacher)
 */
export const getTeacherSponsorshipStatus = asyncHandler(async (req, res) => {
  if (!(await userHasRole(req.user, 'teacher'))) {
    throw new ErrorResponse('Chỉ tài khoản Giáo viên mới có quyền xem thông tin này.', 403)
  }

  const now = new Date()
  const activeSub = await findBestActiveSubscription(Subscription, {
    user: req.user._id,
    targetRole: 'teacher',
    status: 'active',
    startDate: { $lte: now },
    endDate: { $gte: now },
  })

  const activePlan = activeSub?.planSlug
    ? await SubscriptionPlan.findOne({ slug: activeSub.planSlug })
    : null

  // Get all active classes taught by this teacher in deterministic order matching tier.service.js
  const classesQuery = Class.find({
    teacher: req.user._id,
    status: 'active',
  })
  const sortedClassesQuery = typeof classesQuery?.sort === 'function'
    ? classesQuery.sort({ createdAt: 1, _id: 1 })
    : classesQuery
  const classes = await attachRoster(await sortedClassesQuery, { populate: 'name email englishLevel' })

  const uniqueStudentMap = new Map()
  classes.forEach((cls) => {
    cls.students.forEach((s) => {
      const id = s._id.toString()
      if (!uniqueStudentMap.has(id)) {
        uniqueStudentMap.set(id, {
          _id: s._id,
          name: s.name,
          email: s.email,
          englishLevel: s.englishLevel,
          className: cls.name,
        })
      }
    })
  })

  // The quota snapshotted when the teacher purchased the plan is the source of
  // truth. Falling back to the current plan is only for legacy subscriptions
  // that predate maxSponsoredStudents.
  const purchasedQuota = Number(activeSub?.maxSponsoredStudents)
  const maxQuota = activeSub
    ? Math.max(0, Number.isFinite(purchasedQuota) && purchasedQuota > 0
      ? purchasedQuota
      : (activePlan?.maxSponsoredStudents ?? purchasedQuota ?? 0))
    : 0
  const allUniqueStudents = Array.from(uniqueStudentMap.values())
  const sponsoredStudents = allUniqueStudents.slice(0, maxQuota)

  res.status(200).json({
    success: true,
    data: {
      hasActiveSubscription: !!activeSub,
      currentTier: activeSub?.tier || 'free',
      planName: activeSub ? `${activeSub.tier.toUpperCase()} Teacher Plan` : 'Chưa đăng ký gói',
      expiresAt: activeSub?.endDate || null,
      maxSponsoredQuota: maxQuota,
      usedQuota: sponsoredStudents.length,
      remainingQuota: Math.max(0, maxQuota - sponsoredStudents.length),
      sponsoredStudents,
    },
  })
})

/**
 * @desc    Get current user's transaction history
 * @route   GET /api/payments/my-transactions
 * @access  Private
 */
export const getMyTransactions = asyncHandler(async (req, res) => {
  const transactions = await PaymentTransaction.find({
    $or: [
      { user: req.user._id },
      { purchasedBy: req.user._id },
    ],
  })
    .select(PAYMENT_STATUS_FIELDS)
    .sort({ createdAt: -1 })
    .limit(50)
    .populate('user', 'name')
  res.status(200).json({ success: true, count: transactions.length, data: transactions })
})

async function findOwnedPaymentStatus(orderCode, userId) {
  return PaymentTransaction.findOne({
    orderCode,
    $or: [
      { user: userId },
      { purchasedBy: userId },
    ],
  })
    .select(PAYMENT_STATUS_FIELDS)
    .populate('user', 'name')
    .lean()
}

function toPaymentStatusPayload(transaction) {
  if (!transaction) return null
  return {
    ...transaction,
    beneficiary: transaction.user,
  }
}

export const getMyPaymentStatus = asyncHandler(async (req, res) => {
  const orderCode = Number(req.params.orderCode)
  if (!Number.isSafeInteger(orderCode) || orderCode <= 0) {
    throw new ErrorResponse('Invalid order code', 400, 'INVALID_ORDER_CODE')
  }
  const transaction = await findOwnedPaymentStatus(orderCode, req.user._id)
  if (!transaction) throw new ErrorResponse('Payment order not found', 404, 'PAYMENT_ORDER_NOT_FOUND')

  res.status(200).json({
    success: true,
    data: toPaymentStatusPayload(transaction),
  })
})

/**
 * Ask PayOS for the authoritative status of one of the caller's orders and
 * activate it if PayOS already confirms the payment. This is the fallback for
 * local/dev or deployment setups where PayOS cannot reach our webhook URL; the
 * webhook remains the primary path and both are idempotent.
 *
 * @route POST /api/payments/my-transactions/:orderCode/sync
 * @access Private (payer or beneficiary)
 */
export const syncMyPaymentStatus = asyncHandler(async (req, res) => {
  const orderCode = Number(req.params.orderCode)
  if (!Number.isSafeInteger(orderCode) || orderCode <= 0) {
    throw new ErrorResponse('Invalid order code', 400, 'INVALID_ORDER_CODE')
  }

  const transaction = await PaymentTransaction.findOne({
    orderCode,
    $or: [
      { user: req.user._id },
      { purchasedBy: req.user._id },
    ],
  })
  if (!transaction) throw new ErrorResponse('Payment order not found', 404, 'PAYMENT_ORDER_NOT_FOUND')

  // Already final: no need to spend a PayOS lookup.
  if (['PAID', 'CANCELLED', 'EXPIRED'].includes(transaction.status)) {
    const current = await findOwnedPaymentStatus(orderCode, req.user._id)
    return res.status(200).json({ success: true, data: toPaymentStatusPayload(current) })
  }

  let payment
  try {
    payment = await getPayOSPaymentInfo(orderCode)
  } catch (error) {
    console.warn('[Payment] On-demand PayOS status lookup failed', {
      orderCode,
      code: error?.code || 'PAYOS_LOOKUP_FAILED',
    })
    throw new ErrorResponse('Unable to verify the payment with PayOS. Please try again.', 502, 'PAYOS_STATUS_LOOKUP_FAILED')
  }

  const providerAmount = Number(payment?.amount)
  if (!Number.isSafeInteger(providerAmount) || !Number.isSafeInteger(transaction.amount)) {
    throw new ErrorResponse('Invalid payment amount from PayOS.', 502, 'PAYOS_STATUS_INVALID')
  }
  if (Number(payment?.orderCode) !== orderCode) {
    throw new ErrorResponse('Payment provider returned a different order.', 502, 'PAYOS_ORDER_MISMATCH')
  }
  const providerLinkId = payment?.paymentLinkId
  if (providerLinkId && transaction.payosPaymentLinkId && providerLinkId !== transaction.payosPaymentLinkId) {
    throw new ErrorResponse('Payment provider returned a different payment link.', 502, 'PAYOS_LINK_MISMATCH')
  }
  const expectedCurrency = String(transaction.currency || 'VND').toUpperCase()
  if (payment?.currency && String(payment.currency).toUpperCase() !== expectedCurrency) {
    throw new ErrorResponse('Currency mismatch', 400, 'PAYMENT_CURRENCY_MISMATCH')
  }
  if (providerAmount !== transaction.amount) {
    throw new ErrorResponse('Amount mismatch', 400, 'PAYMENT_AMOUNT_MISMATCH')
  }
  const providerStatus = String(payment?.status || '').toUpperCase()

  if (providerStatus === 'PAID') {
    await activatePaidTransaction(orderCode, {
      ...(transaction.webhookData || {}),
      orderCode,
      amount: providerAmount,
      currency: payment.currency || expectedCurrency,
      code: '00',
      desc: 'Reconciled from PayOS payment status',
      reference: payment.transactions?.at(-1)?.reference || '',
    }, { source: 'RECONCILE', providerResponse: payment })
  } else if (['CANCELLED', 'EXPIRED', 'FAILED'].includes(providerStatus)) {
    const status = providerStatus === 'CANCELLED' ? 'CANCELLED' : 'EXPIRED'
    await PaymentTransaction.updateOne(
      { _id: transaction._id, status: 'PENDING' },
      { $set: { status } },
    )
  }

  const updated = await findOwnedPaymentStatus(orderCode, req.user._id)
  res.status(200).json({ success: true, data: toPaymentStatusPayload(updated) })
})
