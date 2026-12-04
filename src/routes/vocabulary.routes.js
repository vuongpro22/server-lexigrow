import { Router } from 'express'
import { getVocabulary, getVocabStats, getVocabGrowth, updateMastery, createVocabulary, getDueToday, reviewVocabulary } from '../controllers/vocabulary.controller.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'

const router = Router()

router.use(protect)
router.use(requirePermission('vocab:practice'))

router.get('/', getVocabulary)
router.post('/', createVocabulary)
router.get('/stats', getVocabStats)
router.get('/growth', getVocabGrowth)
router.get('/due-today', getDueToday)
router.post('/review', reviewVocabulary)
router.patch('/:id', updateMastery)

export default router
