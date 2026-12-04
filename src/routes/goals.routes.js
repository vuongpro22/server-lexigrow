import { Router } from 'express'
import { getCurrentGoals, createGoals, updateGoals, getRecommendations } from '../controllers/goals.controller.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'

const router = Router()

router.use(protect)
router.use(requirePermission('vocab:practice'))

router.route('/')
  .get(getCurrentGoals)
  .post(createGoals)

router.get('/recommendations', getRecommendations)
router.put('/:id', updateGoals)

export default router
