import { Router } from 'express'
import {
  createEssay, getEssays, getEssay,
  updateEssay, submitEssay, deleteEssay,
  getEssaysByStudent, getSuggestedTopics,
  requestRevision, getPasteConfig,
  runAIHelper,
} from '../controllers/essay.controller.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'
import { submitRevision, retryRevision, getRevisions } from '../controllers/essayRevision.controller.js'
import { aiLearningLimiter } from '../middleware/learningRateLimit.js'

const router = Router()

router.use(protect) // All essay routes require authentication
router.post('/submit-revision', requirePermission('essay:write'), aiLearningLimiter, submitRevision)
router.post('/revisions/:revisionId/analyze', requirePermission('essay:write'), aiLearningLimiter, retryRevision)
router.post('/:id/revisions', requirePermission('essay:write'), aiLearningLimiter, submitRevision)
router.get('/:id/revisions', requirePermission('essay:write'), getRevisions)

router.route('/')
  .post(requirePermission('essay:write'), createEssay)
  // No role guard here: getEssays scopes the query with essayVisibilityFilter,
  // which is the single place deciding what each role may list. Guarding twice
  // let admin/teacher/parent 403 on a route the controller already handles.
  .get(getEssays)

router.post('/ai-helper', requirePermission('essay:write'), aiLearningLimiter, runAIHelper)
router.get('/paste-config', requirePermission('essay:write'), getPasteConfig)
router.get('/suggest-topics', requirePermission('essay:write'), aiLearningLimiter, getSuggestedTopics)

router.route('/:id')
  .get(getEssay)
  .put(requirePermission('essay:write'), updateEssay)
  .delete(requirePermission('essay:write'), deleteEssay)

router.patch('/:id/submit', requirePermission('essay:write'), aiLearningLimiter, submitEssay)
router.patch('/:id/request-revision', requirePermission('essay:grade'), requestRevision)

router.get('/student/:studentId', requirePermission('essay:grade'), getEssaysByStudent)

export default router
