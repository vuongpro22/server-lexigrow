import { Router } from 'express'
import {
  getPendingEssays, createFeedback,
  updateFeedback, submitFeedback, getFeedbackByEssay,
} from '../controllers/feedback.controller.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'

const router = Router()

router.use(protect)

router.get('/pending', requirePermission('essay:grade'), getPendingEssays)
router.get('/essay/:essayId', getFeedbackByEssay)
router.post('/:essayId', requirePermission('essay:grade'), createFeedback)
router.put('/:id', requirePermission('essay:grade'), updateFeedback)
router.patch('/:id/submit', requirePermission('essay:grade'), submitFeedback)

export default router
