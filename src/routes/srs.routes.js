import { Router } from 'express'
import { protect, requirePermission } from '../middleware/auth.middleware.js'
import { submitSrsReview, getSrsDue } from '../controllers/srs.controller.js'
const router = Router()
router.use(protect, requirePermission('vocab:practice'))
router.post('/review', submitSrsReview)
router.get('/due', getSrsDue)
export default router
