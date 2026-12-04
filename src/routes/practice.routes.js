import { Router } from 'express'
import { protect, requirePermission } from '../middleware/auth.middleware.js'
import { submitPractice } from '../controllers/practice.controller.js'
const router = Router()
router.use(protect, requirePermission('vocab:practice'))
router.post('/submit', submitPractice)
export default router
