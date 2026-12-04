import { Router } from 'express'
import {
  getAuditLogs,
  getSystemAnalytics,
  seedMockData,
  getConfigs,
  updateConfigs,
  getAILogs,
  getAIMonitoringAnalytics,
  forceReleaseMutationLock,
} from '../controllers/admin.controller.js'
import {
  getUsers,
  updateUserStatus,
  updateUserRole,
  resetUserPassword,
  deleteUser,
  getPendingApprovals,
  approveUser,
  rejectUser,
  sendStudentVerification,
} from '../controllers/admin.user.controller.js'
import {
  listAnnouncements,
  getAnnouncementStats,
  createAnnouncement,
  updateAnnouncement,
  deleteAnnouncement,
} from '../controllers/admin.announcement.controller.js'

import { protect, requirePermission } from '../middleware/auth.middleware.js'
import { adminLimiter } from '../middleware/rateLimit.middleware.js'

const router = Router()

// Seed creates accounts with a known default password, so it must never be
// reachable in production.
const devOnly = (req, res, next) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({ success: false, message: 'This endpoint is disabled in production' })
  }
  next()
}

router.use(protect)
// Any admin-console permission opens the router; each route then checks its own.
router.use(requirePermission('audit:read', 'system:configure', 'ai:configure', 'user:manage', 'announcement:manage'))
router.use(adminLimiter)

// ── System / Audit ────────────────────────────────────────
router.get('/logs', requirePermission('audit:read'), getAuditLogs)
router.get('/analytics', requirePermission('audit:read'), getSystemAnalytics)
router.post('/logs/seed', requirePermission('audit:read'), devOnly, seedMockData)
router.delete('/mutation-lock', requirePermission('system:configure'), forceReleaseMutationLock)

// ── Config routes ─────────────────────────────────────────
router.get('/config', requirePermission('system:configure'), getConfigs)
router.put('/config', requirePermission('system:configure'), updateConfigs)

// ── AI Monitoring routes ──────────────────────────────────
router.get('/ai/logs', requirePermission('ai:configure'), getAILogs)
router.get('/ai/monitoring', requirePermission('ai:configure'), getAIMonitoringAnalytics)

// ── User Management routes ────────────────────────────────
router.get('/users', requirePermission('user:manage'), getUsers)
router.patch('/users/:id/status', requirePermission('user:manage'), updateUserStatus)
router.patch('/users/:id/role', requirePermission('user:manage'), updateUserRole)
router.post('/users/:id/reset-password', requirePermission('user:manage'), resetUserPassword)
router.delete('/users/:id', requirePermission('user:manage'), deleteUser)

// ── Approval routes ───────────────────────────────────────
router.get('/approvals', requirePermission('user:manage'), getPendingApprovals)
router.post('/approvals/:id/approve', requirePermission('user:manage'), approveUser)
router.post('/approvals/:id/reject', requirePermission('user:manage'), rejectUser)
router.post('/approvals/:id/verify-via-student', requirePermission('user:manage'), sendStudentVerification)

// ── Announcement routes ───────────────────────────────────
router.get('/announcements', requirePermission('announcement:manage'), listAnnouncements)
router.get('/announcements/stats', requirePermission('announcement:manage'), getAnnouncementStats)
router.post('/announcements', requirePermission('announcement:manage'), createAnnouncement)
router.patch('/announcements/:id', requirePermission('announcement:manage'), updateAnnouncement)
router.delete('/announcements/:id', requirePermission('announcement:manage'), deleteAnnouncement)

export default router
