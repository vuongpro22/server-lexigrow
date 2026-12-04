import { Router } from 'express'
import { getOverview, getGrowthChart, getMilestones, getWeeklyComparison, getStreak } from '../controllers/progress.controller.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'
import { getActiveVocabulary, getWordEvidence } from '../controllers/learningProgress.controller.js'

const router = Router()

router.use(protect)
router.use(requirePermission('vocab:practice', 'class_analytics:read', 'child:monitor'))
router.get('/active-vocabulary', requirePermission('vocab:practice'), getActiveVocabulary)
router.get('/evidence', requirePermission('vocab:practice'), getWordEvidence)
router.get('/evidence/:word', requirePermission('vocab:practice'), getWordEvidence)

router.get('/overview', getOverview)
router.get('/growth-chart', getGrowthChart)
router.get('/milestones', getMilestones)
router.get('/weekly-comparison', getWeeklyComparison)
router.get('/streak', getStreak)

export default router
