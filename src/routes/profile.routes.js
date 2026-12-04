import { Router } from 'express'
import { getProfile, updateProfile, changePassword, updateNotifications, confirmEmailChange } from '../controllers/profile.controller.js'
import { emailChangeRequestLimiter, emailChangeVerifyLimiter } from '../middleware/rateLimit.middleware.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'
import { getLearningProfile, updateLearningProfile } from '../controllers/learningProfile.controller.js'

const router = Router()

router.use(protect)
router.route('/learning').get(requirePermission('vocab:practice'), getLearningProfile).put(requirePermission('vocab:practice'), updateLearningProfile)

router.route('/')
  .get(getProfile)
  .put(emailChangeRequestLimiter, updateProfile)

router.post('/email/confirm', emailChangeVerifyLimiter, confirmEmailChange)

router.put('/password', changePassword)
router.put('/notifications', updateNotifications)

export default router
