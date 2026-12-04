import { Router } from 'express'
import {
  createClass, getClasses, getClassDetail,
  updateClass, deleteClass, addStudent, removeStudent,
  getAdminClasses, forceEnrollStudent, forceUnenrollStudent, transferStudent,
  archiveClassByAdmin, deleteClassByAdmin, getAdminClassDetail, getAdminUsers, updateClassByAdmin,
  getAdminClassOptions, getAdminStudentClasses, restoreClassByAdmin,
  getStudentClassDetail, joinClassByCode, getMyPendingClasses, handleJoinRequest
} from '../controllers/class.controller.js'
import { getClassAnalytics, getClassInsights, getClassLeaderboard } from '../controllers/teacher.controller.js'
import { protect, requirePermission } from '../middleware/auth.middleware.js'
import { adminLimiter } from '../middleware/rateLimit.middleware.js'

const router = Router()

router.use(protect)

// Student-specific join routes (placed before /:id)
router.post('/join', requirePermission('class:join'), joinClassByCode)
router.get('/my-pending', requirePermission('class:join'), getMyPendingClasses)

router.get('/:id/student-view', requirePermission('class:join'), getStudentClassDetail)

router.route('/')
  .post(requirePermission('class:manage'), createClass)
  .get(requirePermission('class:manage', 'class:join'), getClasses)

// Admin-specific class routes (placed before /:id). Every /admin path is
// admin-only, so the role check and the shared admin rate limit run once here.
router.use('/admin', requirePermission('class:administer'), adminLimiter)
router.route('/admin')
  .get(requirePermission('class:administer'), getAdminClasses)

router.get('/admin/users', requirePermission('class:administer'), getAdminUsers)
router.get('/admin/options', requirePermission('class:administer'), getAdminClassOptions)
router.get('/admin/students/:studentId/classes', requirePermission('class:administer'), getAdminStudentClasses)
router.get('/admin/:id', requirePermission('class:administer'), getAdminClassDetail)
router.put('/admin/:id', requirePermission('class:administer'), updateClassByAdmin)
router.post('/admin/transfer', requirePermission('class:administer'), transferStudent)
router.post('/admin/:id/enroll', requirePermission('class:administer'), forceEnrollStudent)
router.post('/admin/:id/unenroll', requirePermission('class:administer'), forceUnenrollStudent)
router.patch('/admin/:id/archive', requirePermission('class:administer'), archiveClassByAdmin)
router.patch('/admin/:id/restore', requirePermission('class:administer'), restoreClassByAdmin)
router.delete('/admin/:id', requirePermission('class:administer'), deleteClassByAdmin)

router.route('/:id')
  .get(requirePermission('class:manage'), getClassDetail)
  .put(requirePermission('class:manage'), updateClass)
  .delete(requirePermission('class:manage'), deleteClass)

router.get('/:id/analytics', requirePermission('class_analytics:read'), getClassAnalytics)
router.get('/:id/insights', requirePermission('class_analytics:read'), getClassInsights)
router.get('/:id/leaderboard', requirePermission('class:manage', 'class:join'), getClassLeaderboard)

router.post('/:id/students', requirePermission('class:manage'), addStudent)
router.delete('/:id/students/:studentId', requirePermission('class:manage'), removeStudent)

router.post('/:id/requests/:studentId/handle', requirePermission('class:manage'), handleJoinRequest)

export default router
