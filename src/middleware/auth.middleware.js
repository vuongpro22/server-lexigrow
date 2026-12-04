import jwt from 'jsonwebtoken'
import User from '../models/User.js'
import ErrorResponse from '../utils/ErrorResponse.js'
import asyncHandler from '../utils/asyncHandler.js'
import { getUserPermissions } from '../services/rbac.service.js'
import { PERMISSIONS, catalogPermissionsFor } from '../config/rbac.js'
if (!process.env.JWT_SECRET) {
  throw new Error('FATAL: JWT_SECRET is not configured')
}

const hasStalePasswordVersion = (decoded, user) => decoded.passwordVersion === undefined
  ? (user.passwordVersion || 0) > 1
  : decoded.passwordVersion !== (user.passwordVersion || 0)


/**
 * Protect routes — verify JWT token
 */
export const protect = asyncHandler(async (req, res, next) => {
  let token

  if (req.cookies?.token && req.cookies.token !== 'none') {
    token = req.cookies.token
  } else if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1]
  }

  if (!token) {
    throw new ErrorResponse('Not authorized to access this route', 401)
  }

  const decoded = jwt.verify(token, process.env.JWT_SECRET)
  req.user = await User.findById(decoded.id)

  if (!req.user) {
    throw new ErrorResponse('User not found', 401)
  }
  if (hasStalePasswordVersion(decoded, req.user)) {
    throw new ErrorResponse('Session expired after password change', 401)
  }
  if (req.user.accountStatus && req.user.accountStatus !== 'active') {
    throw new ErrorResponse('Account is not active', 403)
  }

  next()
})

/**
 * Authorize by role
 */
export const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      throw new ErrorResponse('Not authorized to access this route', 401)
    }
    if (!roles.includes(req.user.role)) {
      throw new ErrorResponse(`Role '${req.user.role}' is not authorized to access this route`, 403)
    }
    next()
  }
}


/**
 * Authorize by permission (RBAC). Passes when the user holds ANY of `codes`.
 *
 * The primary role (`User.role`) is checked against the catalog first, with no
 * database read: `ensureRbacCatalog()` makes RolePermission mirror the catalog
 * at boot. Only when that misses are extra role grants (UserRole) loaded, once
 * per request, and cached on `req.permissions`.
 */
const knownPermissionCodes = new Set(PERMISSIONS.map(p => p.code))

export const requirePermission = (...codes) => {
  if (!codes.length) throw new Error('requirePermission needs at least one permission code')
  const unknown = codes.filter(code => !knownPermissionCodes.has(code))
  if (unknown.length) throw new Error(`requirePermission: unknown permission ${unknown.join(', ')}`)
  return asyncHandler(async (req, res, next) => {
    if (!req.user) {
      throw new ErrorResponse('Not authorized to access this route', 401)
    }
    const primary = catalogPermissionsFor(req.user.role)
    if (codes.some(code => primary.includes(code))) return next()
    if (!req.permissions) {
      req.permissions = new Set(await getUserPermissions(req.user))
    }
    if (!codes.some(code => req.permissions.has(code))) {
      throw new ErrorResponse('You do not have permission to perform this action', 403)
    }
    next()
  })
}


/**
 * Optional authentication — populates req.user if valid token present, but doesn't block guests
 */
export const optionalAuth = asyncHandler(async (req, res, next) => {
  let token

  if (req.cookies?.token && req.cookies.token !== 'none') {
    token = req.cookies.token
  } else if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1]
  }

  if (token) {
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET)
      const user = await User.findById(decoded.id)
      if (user
        && !hasStalePasswordVersion(decoded, user)
        && (!user.accountStatus || user.accountStatus === 'active')) {
        req.user = user
      }
    } catch {
      // Continue as guest if token is invalid or expired
    }
  }

  next()
})
