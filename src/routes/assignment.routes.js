import { Router } from 'express'
import {
  createAssignment,
  getAssignmentsByClass,
  getAssignmentInbox,
  getAssignmentById,
  updateAssignment,
  deleteAssignment,
  getAssignmentSubmissions,
} from '../controllers/assignment.controller.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'

const router = Router()

router.use(protect)

// Student: get their assignment inbox
router.get('/inbox', requirePermission('class:join'), getAssignmentInbox)

// Teacher: get submissions for assignment
router.get('/:id/submissions', requirePermission('assignment:manage'), getAssignmentSubmissions)

// Teacher: create; Both: list assignments by class
router.route('/')
  .post(requirePermission('assignment:manage'), createAssignment)
  .get(requirePermission('assignment:manage', 'class:join'), getAssignmentsByClass)

// Both: get single assignment; teacher: update/delete
router.route('/:id')
  .get(requirePermission('assignment:manage', 'class:join'), getAssignmentById)
  .put(requirePermission('assignment:manage'), updateAssignment)
  .delete(requirePermission('assignment:manage'), deleteAssignment)

export default router
