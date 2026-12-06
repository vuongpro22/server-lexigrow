import Notification from '../models/Notification.js'
import ParentStudentLink from '../models/ParentStudentLink.js'
import { activateParentStudentLink } from '../services/parentLink.service.js'
import { syncParentLinkedRooms } from '../services/socket.service.js'
import { createNotification } from '../services/notification.service.js'
import asyncHandler from '../utils/asyncHandler.js'
import ErrorResponse from '../utils/ErrorResponse.js'
import User from '../models/User.js'
import sendEmail from '../utils/sendEmail.js'
import Announcement from '../models/Announcement.js'
import { getUserRoleCodes } from '../services/rbac.service.js'

/**
 * @desc    Announcements live right now, for the popup every visitor sees
 * @route   GET /api/notifications/announcements
 * @access  Public — guests see the "all" audience only
 */
export const getPublishedAnnouncements = asyncHandler(async (req, res) => {
  const now = new Date()
  // A guest has no role, so their audience is just "all".
  const userRoles = req.user ? await getUserRoleCodes(req.user) : []
  const audiences = ['all', ...userRoles]
  const items = await Announcement.aggregate([
    {
      $match: {
        status: 'published',
        audience: { $in: audiences },
        $and: [
          { $or: [{ publishAt: null }, { publishAt: { $lte: now } }] },
          { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
        ],
      },
    },
    {
      $addFields: {
        priorityRank: {
          $switch: {
            branches: [
              { case: { $eq: ['$priority', 'critical'] }, then: 0 },
              { case: { $eq: ['$priority', 'important'] }, then: 1 },
            ],
            default: 2,
          },
        },
      },
    },
    { $sort: { priorityRank: 1, createdAt: -1 } },
    { $limit: 10 },
    { $project: { title: 1, body: 1, priority: 1, createdAt: 1 } },
  ])

  res.status(200).json({ success: true, data: items })
})

/**
 * @desc    Lấy danh sách thông báo của user đang đăng nhập
 * @route   GET /api/notifications
 * @access  Private (student, parent, teacher)
 */
export const getNotifications = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, unreadOnly } = req.query

  const query = { recipient: req.user._id }
  if (unreadOnly === 'true') query.isRead = false

  const notifications = await Notification.find(query)
    .populate('sender', 'name role')
    .populate('alert', 'type metric detail')
    .sort({ createdAt: -1 })
    .skip((page - 1) * Number(limit))
    .limit(Number(limit))

  const total = await Notification.countDocuments(query)
  const unreadCount = await Notification.countDocuments({
    recipient: req.user._id,
    isRead: false,
  })

  res.status(200).json({
    success: true,
    count: notifications.length,
    total,
    unreadCount,
    page: Number(page),
    data: notifications,
  })
})

/**
 * @desc    Đánh dấu một thông báo đã đọc
 * @route   PATCH /api/notifications/:id/read
 * @access  Private
 */
export const markNotificationRead = asyncHandler(async (req, res) => {
  const notification = await Notification.findOne({
    _id: req.params.id,
    recipient: req.user._id,
  })

  if (!notification) {
    throw new ErrorResponse('Notification not found', 404)
  }

  notification.isRead = true
  await notification.save()

  res.status(200).json({ success: true, data: notification })
})

/**
 * @desc    Đánh dấu TẤT CẢ thông báo chưa đọc của user đã đọc
 * @route   PATCH /api/notifications/read-all
 * @access  Private
 */
export const markAllNotificationsRead = asyncHandler(async (req, res) => {
  await Notification.updateMany(
    { recipient: req.user._id, isRead: false },
    { $set: { isRead: true } }
  )

  res.status(200).json({ success: true, message: 'All notifications marked as read' })
})

/**
 * @desc    Lấy số lượng thông báo chưa đọc (dùng để hiển thị badge)
 * @route   GET /api/notifications/unread-count
 * @access  Private
 */
export const getUnreadCount = asyncHandler(async (req, res) => {
  const count = await Notification.countDocuments({
    recipient: req.user._id,
    isRead: false,
  })

  res.status(200).json({ success: true, data: { count } })
})

// ─────────────────────────────────────────────────────────────
// POST /api/notifications/:id/respond-parent-request
// ─────────────────────────────────────────────────────────────
export const respondParentRequest = asyncHandler(async (req, res) => {
  const { action } = req.body // 'approve' or 'reject'
  if (!['approve', 'reject'].includes(action)) {
    throw new ErrorResponse('Vui lòng chọn hành động approve hoặc reject', 400)
  }

  const notification = await Notification.findOne({
    _id: req.params.id,
    recipient: req.user._id,
  })

  if (!notification) {
    throw new ErrorResponse('Thông báo không tìm thấy', 404)
  }

  if (notification.type !== 'parent_notice' || !notification.relatedUser) {
    throw new ErrorResponse('Thông báo này không hỗ trợ hành động này', 400)
  }

  const parent = await User.findById(notification.relatedUser)
  if (!parent) {
    throw new ErrorResponse('Không tìm thấy phụ huynh tương ứng', 404)
  }
  if (parent.role !== 'parent') {
    throw new ErrorResponse('Tài khoản này không còn là phụ huynh.', 409)
  }
  const originalStatus = parent.accountStatus
  const saveParentStatus = async () => {
    // A pending parent notice must never suspend a user promoted to admin
    // between this read and write. Keep the role/status check atomic.
    const result = await User.updateOne(
      { _id: parent._id, role: 'parent', accountStatus: originalStatus },
      { $set: { accountStatus: parent.accountStatus, statusNote: parent.statusNote } },
    )
    if (result.matchedCount !== 1) {
      throw new ErrorResponse('Tài khoản đã thay đổi. Vui lòng tải lại trang.', 409)
    }
  }

  if (action === 'approve') {
    if (!['pending_approval', 'active'].includes(parent.accountStatus)) {
      throw new ErrorResponse('Tài khoản phụ huynh không ở trạng thái chờ duyệt', 400)
    }

    parent.accountStatus = 'active'
    parent.statusNote = `Approved via student ${req.user.name} (${req.user.email}) confirmation on ${new Date().toISOString()}`
    await saveParentStatus()

    // Approving only flipped the status before, so the parent logged in to an
    // empty dashboard. The confirmation is the link — record it here. The
    // helper is idempotent and tolerates a concurrent code-based link.
    await activateParentStudentLink({
      parentId: parent._id,
      studentId: req.user._id,
    })

    // Add the newly confirmed child's rooms to any live parent session.
    await syncParentLinkedRooms(parent._id)

    // Send email to parent
    try {
      await sendEmail({
        email: parent.email,
        subject: '[LexiGrow] Tài khoản của bạn đã được phê duyệt thành công!',
        message: `Xin chào ${parent.name}, tài khoản phụ huynh của bạn đã được học sinh ${req.user.name} phê duyệt thành công. Bạn có thể đăng nhập ngay bây giờ.`,
        html: `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px;border:1px solid #e0e7ff;border-radius:12px">
            <h2 style="color:#005bbf;text-align:center">✅ Tài khoản đã được duyệt!</h2>
            <p>Xin chào <strong>${parent.name}</strong>,</p>
            <p>Tài khoản <strong>phụ huynh</strong> của bạn trên hệ thống <strong>LexiGrow</strong> đã được học sinh <strong>${req.user.name}</strong> phê duyệt thành công.</p>
            <p>Bạn có thể đăng nhập và bắt đầu theo dõi tiến trình học tập của con ngay bây giờ.</p>
            <div style="text-align:center;margin:24px 0">
              <a href="${process.env.CLIENT_URL || 'http://localhost:5173'}/login" 
                 style="background:#005bbf;color:#fff;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:700">
                Đăng nhập ngay
              </a>
            </div>
            <hr style="border:0;border-top:1px solid #eee;margin:20px 0"/>
            <p style="color:#999;font-size:12px;text-align:center">LexiGrow © 2026 - Measured Writing Growth</p>
          </div>
        `,
      })
    } catch (emailErr) {
      console.error('[Notification] Failed to send parent approval email:', emailErr.message)
    }

    notification.message = `You approved the linking request from parent ${parent.name} (${parent.email}).`

    try {
      await createNotification({
        recipient: parent._id,
        sender: req.user._id,
        title: 'Yêu cầu liên kết được chấp nhận',
        message: `Học sinh ${req.user.name} đã xác nhận liên kết với tài khoản phụ huynh của bạn.`,
        type: 'parent_notice',
        link: '/parent/dashboard',
      })
    } catch (notifErr) {
      console.error('[Notification] Failed to notify parent on approval:', notifErr.message)
    }
  } else {
    // action === 'reject'
    parent.accountStatus = 'rejected'
    parent.statusNote = `Rejected via student ${req.user.name} (${req.user.email}) confirmation on ${new Date().toISOString()}`
    await saveParentStatus()

    await ParentStudentLink.updateMany(
      { parent: parent._id, student: req.user._id, status: 'active' },
      { $set: { status: 'revoked', revokedAt: new Date(), revokedBy: req.user._id } }
    )
    await syncParentLinkedRooms(parent._id, { revokedStudentId: req.user._id })

    notification.message = `You declined the linking request from parent ${parent.name} (${parent.email}).`

    try {
      await createNotification({
        recipient: parent._id,
        sender: req.user._id,
        title: 'Yêu cầu liên kết bị từ chối',
        message: `Học sinh ${req.user.name} đã từ chối yêu cầu liên kết phụ huynh.`,
        type: 'parent_notice',
        link: '',
      })
    } catch (notifErr) {
      console.error('[Notification] Failed to notify parent on rejection:', notifErr.message)
    }
  }

  // Mark notification as read and save updated message
  notification.isRead = true
  await notification.save()

  console.log(`[Notification] Student ${req.user.email} ${action}d parent ${parent.email} request`)

  res.status(200).json({ success: true, data: notification })
})
