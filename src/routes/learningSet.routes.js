import { Router } from 'express'
import {
  getLearningSets,
  getExploreLearningSets,
  getLearningSetBySlug,
  createLearningSet,
  updateLearningSet,
  deleteLearningSet
} from '../controllers/learningSet.controller.js'
import { protect, requirePermission, optionalAuth } from '../middleware/auth.middleware.js'

const router = Router()

// Public / Guest accessible explore route
router.get('/explore', optionalAuth, getExploreLearningSets)

router.route('/')
  .get(optionalAuth, getLearningSets)
  .post(protect, requirePermission('content:manage'), createLearningSet)

router.route('/:slug')
  .get(optionalAuth, getLearningSetBySlug)
  .put(protect, requirePermission('content:manage'), updateLearningSet)
  .delete(protect, requirePermission('content:manage'), deleteLearningSet)

export default router
