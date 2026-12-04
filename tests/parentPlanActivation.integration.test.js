import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import User from '../src/models/User.js'
import ParentStudentLink from '../src/models/ParentStudentLink.js'
import SubscriptionPlan from '../src/models/SubscriptionPlan.js'
import Subscription from '../src/models/Subscription.js'
import PaymentTransaction from '../src/models/PaymentTransaction.js'
import Notification from '../src/models/Notification.js'
import { createPayOSPaymentLink, getPayOSPaymentInfo, verifyPayOSWebhookData } from '../src/services/payos.service.js'
import {
  createPayment,
  activatePaidTransaction,
  getMySubscription,
  getMyPaymentStatus,
  getMyTransactions,
  payosWebhook,
  syncMyPaymentStatus,
} from '../src/controllers/payment.controller.js'

vi.mock('../src/services/payos.service.js', () => ({
  createPayOSPaymentLink: vi.fn(),
  getPayOSPaymentInfo: vi.fn(),
  verifyPayOSWebhookData: vi.fn(),
}))

let mongo
let parent
let child
let studentPlan

function response() {
  const res = {
    statusCode: null,
    body: null,
    status: vi.fn(code => {
      res.statusCode = code
      return res
    }),
    json: vi.fn(body => {
      res.body = body
      return res
    }),
  }
  return res
}

async function invoke(handler, req) {
  const res = response()
  const next = vi.fn()
  await handler(req, res, next)
  return { res, next }
}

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
  ;[parent, child] = await User.create([
    { name: 'Parent', email: 'parent@example.test', password: 'password1', role: 'parent', accountStatus: 'active' },
    { name: 'Child', email: 'child@example.test', password: 'password1', role: 'student', accountStatus: 'active' },
  ])
  await ParentStudentLink.create({
    parent: parent._id,
    student: child._id,
    relationship: 'mother',
    status: 'active',
  })
  studentPlan = await SubscriptionPlan.create({
    slug: 'student-plus',
    name: 'Student Plus',
    targetRole: 'student',
    tier: 'plus',
    monthlyPrice: 59000,
    yearlyPrice: 499000,
    features: ['15 AI essays/day'],
    isActive: true,
  })
  createPayOSPaymentLink.mockResolvedValue({
    paymentLinkId: 'payos-1',
    checkoutUrl: 'https://checkout.payos.vn/test',
    qrCode: 'qr',
  })
  getPayOSPaymentInfo.mockReset()
  verifyPayOSWebhookData.mockReset()
})

describe('Parent plan purchase end-to-end', () => {
  it('activates the subscription on the child account and notifies both sides', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })

    expect(purchase.next).not.toHaveBeenCalled()
    expect(purchase.res.statusCode).toBe(200)
    const orderCode = purchase.res.body.data.orderCode
    expect(createPayOSPaymentLink).toHaveBeenCalledWith(expect.objectContaining({
      amount: 59000,
      buyerEmail: parent.email,
    }))

    const pending = await PaymentTransaction.findOne({ orderCode })
    expect(String(pending.user)).toBe(String(child._id))
    expect(String(pending.purchasedBy)).toBe(String(parent._id))
    expect(pending.status).toBe('PENDING')

    await activatePaidTransaction(orderCode, {
      orderCode,
      amount: 59000,
      reference: 'payos-ref',
    })

    const paid = await PaymentTransaction.findOne({ orderCode })
    expect(paid.status).toBe('PAID')

    const subscription = await Subscription.findOne({
      user: child._id,
      targetRole: 'student',
      status: 'active',
    })
    expect(subscription).toMatchObject({
      tier: 'plus',
      planSlug: 'student-plus',
      amountPaid: 59000,
    })

    const childTier = await invoke(getMySubscription, { user: child })
    expect(childTier.res.body.data).toMatchObject({
      tier: 'plus',
      source: 'personal_subscription',
    })

    const parentStatus = await invoke(getMyPaymentStatus, {
      user: parent,
      params: { orderCode: String(orderCode) },
    })
    expect(parentStatus.res.body.data.status).toBe('PAID')
    expect(parentStatus.res.body.data.beneficiary).toMatchObject({ name: 'Child' })

    expect(await Notification.countDocuments({ recipient: child._id })).toBe(1)
    expect(await Notification.countDocuments({ recipient: parent._id })).toBe(1)
  })

  it('does not activate when PayOS amount does not match the transaction', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })
    const orderCode = purchase.res.body.data.orderCode

    await expect(activatePaidTransaction(orderCode, {
      orderCode,
      amount: 1000,
    })).rejects.toMatchObject({ code: 'PAYMENT_AMOUNT_MISMATCH' })

    const transaction = await PaymentTransaction.findOne({ orderCode })
    expect(transaction.status).toBe('PENDING')
    expect(await Subscription.countDocuments({ user: child._id, status: 'active' })).toBe(0)
  })

  it('reconciles a paid order on demand when the webhook was not delivered', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })
    const orderCode = purchase.res.body.data.orderCode
    getPayOSPaymentInfo.mockResolvedValue({
      orderCode,
      amount: 59000,
      currency: 'VND',
      status: 'PAID',
      transactions: [{ reference: 'payos-sync-ref' }],
    })

    const sync = await invoke(syncMyPaymentStatus, {
      user: parent,
      params: { orderCode: String(orderCode) },
    })

    expect(sync.next).not.toHaveBeenCalled()
    expect(sync.res.statusCode).toBe(200)
    expect(sync.res.body.data.status).toBe('PAID')
    expect(sync.res.body.data.beneficiary).toMatchObject({ name: 'Child' })

    const transaction = await PaymentTransaction.findOne({ orderCode })
    expect(transaction.status).toBe('PAID')
    expect(transaction.activationSource).toBe('RECONCILE')
    expect(transaction.reconcileData).toMatchObject({ status: 'PAID', amount: 59000 })
    const subscription = await Subscription.findOne({ orderCode })
    expect(subscription).toMatchObject({
      status: 'active',
      tier: 'plus',
      amountPaid: 59000,
      payosTransactionId: 'payos-sync-ref',
    })
  })

  it('activates exactly once when a webhook and on-demand sync race', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })
    const orderCode = purchase.res.body.data.orderCode
    getPayOSPaymentInfo.mockResolvedValue({
      orderCode,
      amount: 59000,
      currency: 'VND',
      status: 'PAID',
      transactions: [{ reference: 'race-ref' }],
    })

    const outcomes = await Promise.allSettled([
      activatePaidTransaction(orderCode, {
        orderCode,
        amount: 59000,
        currency: 'VND',
        code: '00',
        reference: 'race-ref',
      }),
      invoke(syncMyPaymentStatus, {
        user: parent,
        params: { orderCode: String(orderCode) },
      }),
      invoke(syncMyPaymentStatus, {
        user: parent,
        params: { orderCode: String(orderCode) },
      }),
    ])

    expect(outcomes.every(outcome => outcome.status === 'fulfilled')).toBe(true)
    expect(await Subscription.countDocuments({ orderCode, status: 'active' })).toBe(1)
    expect((await PaymentTransaction.findOne({ orderCode })).status).toBe('PAID')
    expect(await Notification.countDocuments({
      recipient: { $in: [parent._id, child._id] },
      message: /Student Plus/,
    })).toBe(2)
  })

  it('stores a late webhook after reconciliation without activating a second time', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })
    const orderCode = purchase.res.body.data.orderCode
    getPayOSPaymentInfo.mockResolvedValue({
      orderCode,
      amount: 59000,
      currency: 'VND',
      status: 'PAID',
      transactions: [{ reference: 'reconcile-ref' }],
    })
    await invoke(syncMyPaymentStatus, {
      user: parent,
      params: { orderCode: String(orderCode) },
    })

    const afterReconcile = await PaymentTransaction.findOne({ orderCode })
    expect(afterReconcile.activationSource).toBe('RECONCILE')
    expect(afterReconcile.webhookData).toBeNull()

    verifyPayOSWebhookData.mockResolvedValue({
      orderCode,
      amount: 59000,
      currency: 'VND',
      code: '00',
      reference: 'late-webhook-ref',
    })
    const webhook = await invoke(payosWebhook, { body: { signature: 'verified' } })

    expect(webhook.res.statusCode).toBe(200)
    expect(await Subscription.countDocuments({ orderCode, status: 'active' })).toBe(1)
    expect(await Notification.countDocuments({
      recipient: { $in: [parent._id, child._id] },
      message: /Student Plus/,
    })).toBe(2)
    const afterWebhook = await PaymentTransaction.findOne({ orderCode })
    expect(afterWebhook.status).toBe('PAID')
    expect(afterWebhook.activationSource).toBe('RECONCILE')
    expect(afterWebhook.webhookData).toMatchObject({ reference: 'late-webhook-ref' })
    expect(afterWebhook.webhookReceivedAt).toBeInstanceOf(Date)
  })

  it('does not let the client decide a pending order is paid', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })
    const orderCode = purchase.res.body.data.orderCode
    getPayOSPaymentInfo.mockResolvedValue({
      orderCode,
      amount: 59000,
      currency: 'VND',
      status: 'PENDING',
    })

    const sync = await invoke(syncMyPaymentStatus, {
      user: parent,
      params: { orderCode: String(orderCode) },
      body: { status: 'PAID', amount: 0, orderCode },
    })

    expect(sync.next).not.toHaveBeenCalled()
    expect(sync.res.body.data.status).toBe('PENDING')
    expect((await PaymentTransaction.findOne({ orderCode })).status).toBe('PENDING')
    expect(await Subscription.countDocuments({ orderCode })).toBe(0)
  })

  it('does not let another account sync or read a parent order', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })
    const orderCode = purchase.res.body.data.orderCode
    const outsider = await User.create({
      name: 'Outsider',
      email: 'outsider@example.test',
      password: 'password1',
      role: 'student',
      accountStatus: 'active',
    })

    const sync = await invoke(syncMyPaymentStatus, {
      user: outsider,
      params: { orderCode: String(orderCode) },
    })

    expect(sync.next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }))
    expect(getPayOSPaymentInfo).not.toHaveBeenCalled()
    expect((await PaymentTransaction.findOne({ orderCode })).status).toBe('PENDING')
  })

  it('keeps a pending order when PayOS reports a different amount', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })
    const orderCode = purchase.res.body.data.orderCode
    getPayOSPaymentInfo.mockResolvedValue({
      orderCode,
      amount: 1000,
      status: 'PAID',
    })

    const sync = await invoke(syncMyPaymentStatus, {
      user: parent,
      params: { orderCode: String(orderCode) },
    })

    expect(sync.next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 400,
      code: 'PAYMENT_AMOUNT_MISMATCH',
    }))
    expect((await PaymentTransaction.findOne({ orderCode })).status).toBe('PENDING')
    expect(await Subscription.countDocuments({ orderCode })).toBe(0)
  })

  it('refuses to activate when PayOS returns a different order code', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })
    const orderCode = purchase.res.body.data.orderCode
    getPayOSPaymentInfo.mockResolvedValue({
      orderCode: orderCode + 1,
      amount: 59000,
      currency: 'VND',
      status: 'PAID',
    })

    const sync = await invoke(syncMyPaymentStatus, {
      user: parent,
      params: { orderCode: String(orderCode) },
    })

    expect(sync.next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 502,
      code: 'PAYOS_ORDER_MISMATCH',
    }))
    expect((await PaymentTransaction.findOne({ orderCode })).status).toBe('PENDING')
    expect(await Subscription.countDocuments({ orderCode })).toBe(0)
  })

  it('refuses to activate when PayOS reports another currency', async () => {
    const purchase = await invoke(createPayment, {
      user: parent,
      body: {
        planSlug: studentPlan.slug,
        billingCycle: 'monthly',
        studentId: String(child._id),
      },
    })
    const orderCode = purchase.res.body.data.orderCode
    getPayOSPaymentInfo.mockResolvedValue({
      orderCode,
      amount: 59000,
      currency: 'USD',
      status: 'PAID',
    })

    const sync = await invoke(syncMyPaymentStatus, {
      user: parent,
      params: { orderCode: String(orderCode) },
    })

    expect(sync.next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 400,
      code: 'PAYMENT_CURRENCY_MISMATCH',
    }))
    expect((await PaymentTransaction.findOne({ orderCode })).status).toBe('PENDING')
    expect(await Subscription.countDocuments({ orderCode })).toBe(0)
  })

  it('does not expose webhook payloads or checkout secrets in transaction history', async () => {
    await PaymentTransaction.create({
      orderCode: 1795490072507518,
      user: child._id,
      purchasedBy: parent._id,
      plan: studentPlan._id,
      planSlug: studentPlan.slug,
      planName: studentPlan.name,
      tier: 'plus',
      targetRole: 'student',
      billingCycle: 'monthly',
      amount: 59000,
      status: 'PAID',
      checkoutUrl: 'https://checkout.payos.vn/secret-link',
      qrCode: 'secret-qr',
      webhookData: {
        counterAccountName: 'Parent Bank',
        counterAccountNumber: '0123456789',
      },
    })

    const history = await invoke(getMyTransactions, { user: parent })

    expect(history.res.statusCode).toBe(200)
    const item = history.res.body.data[0]
    expect(item.orderCode).toBe(1795490072507518)
    expect(item.webhookData).toBeUndefined()
    expect(item.checkoutUrl).toBeUndefined()
    expect(item.qrCode).toBeUndefined()
  })
})
