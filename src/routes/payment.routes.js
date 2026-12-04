import { Router } from 'express'
import {
  getPlans,
  getMySubscription,
  getChildSubscription,
  createPayment,
  payosWebhook,
  getTeacherSponsorshipStatus,
  getMyTransactions,
  getMyPaymentStatus,
  syncMyPaymentStatus,
} from '../controllers/payment.controller.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'
import { payosWebhookLimiter, paymentStatusSyncLimiter, createPaymentLinkLimiter } from '../middleware/rateLimit.middleware.js'

const router = Router()

// Public routes
router.get('/plans', getPlans)
router.post('/payos-webhook', payosWebhookLimiter, payosWebhook)

// Protected routes
router.use(protect)
router.get('/my-subscription', getMySubscription)
router.get('/children/:studentId/subscription', requirePermission('child:monitor'), getChildSubscription)
router.get('/my-transactions', getMyTransactions)
router.get('/my-transactions/:orderCode', getMyPaymentStatus)
router.post('/my-transactions/:orderCode/sync', paymentStatusSyncLimiter, syncMyPaymentStatus)
router.post('/create-payment-link', createPaymentLinkLimiter, createPayment)
router.get('/teacher-sponsorship', requirePermission('sponsorship:read'), getTeacherSponsorshipStatus)

export default router
