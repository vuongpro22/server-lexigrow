import { Router } from 'express'
import {
  adminGetPlans,
  adminCreatePlan,
  adminUpdatePlan,
  adminDeletePlan,
  adminGetPricingStats,
  adminGetTransactions,
  adminGetSubscriptions,
  adminGrantSubscription,
} from '../controllers/admin.pricing.controller.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'
import { adminLimiter } from '../middleware/rateLimit.middleware.js'

const router = Router()

router.use(protect)
router.use(requirePermission('plan:manage'))
router.use(adminLimiter)

router.route('/plans')
  .get(adminGetPlans)
  .post(adminCreatePlan)

router.route('/plans/:id')
  .put(adminUpdatePlan)
  .delete(adminDeletePlan)

router.get('/stats', adminGetPricingStats)
router.get('/transactions', adminGetTransactions)
router.get('/subscriptions', adminGetSubscriptions)
router.post('/grant-subscription', adminGrantSubscription)

export default router
