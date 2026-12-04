import mongoose from 'mongoose'
import { primaryRoleCodesFor, syncPrimaryRole, userIdsWithPrimaryRole } from '../services/rbac.service.js'
import { ROLE_CODES } from '../config/rbac.js'
import bcrypt from 'bcryptjs'
import { EMAIL_PATTERN, MAX_NAME_LENGTH, MIN_PASSWORD_LENGTH } from '../utils/accountValidation.js'

const userSchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Please add a name'],
    trim: true,
    maxlength: [MAX_NAME_LENGTH, 'Name cannot be more than 100 characters'],
  },
  email: {
    type: String,
    required: [true, 'Please add an email'],
    unique: true,
    lowercase: true,
    trim: true,
    match: [EMAIL_PATTERN, 'Please add a valid email'],
  },
  password: {
    type: String,
    required: [true, 'Please add a password'],
    minlength: [MIN_PASSWORD_LENGTH, 'Password must be at least 6 characters'],
    select: false, // Don't return password by default
  },
  // `role` is not stored on the user: it is a virtual backed by the user's
  // primary UserRole row (see the RBAC section below the schema).
  // Student-specific fields
  learningProfile: {
    interests: { type: [String], default: [] },
    targetLevel: { type: String, enum: ['A2', 'B1', 'B2', 'C1'], default: 'B1' },
    dailyGoalMinutes: { type: Number, enum: [5, 10, 15, 20], default: 10 },
    pace: { type: String, enum: ['standard', 'intensive', 'relaxed'], default: 'standard' },
    onboardingCompleted: { type: Boolean, default: false },
    timezone: { type: String, default: 'Asia/Ho_Chi_Minh' },
  },
  englishLevel: {
    type: String,
    enum: ['A1', 'A2', 'B1', 'B2', 'C1', 'C2', ''],
    default: '',
  },
  anonymousNickname: {
    type: String,
    trim: true,
    default: '',
  },
  // Teacher-specific fields
  institution: {
    type: String,
    trim: true,
    default: '',
  },
  // Parent-student relationships live in ParentStudentLink only.
  // Shared fields
  avatar: {
    type: String,
    default: '',
  },
  googleId: {
    type: String,
    default: '',
  },
  notifications: {
    email: { type: Boolean, default: true },
    push: { type: Boolean, default: true },
    weekly: { type: Boolean, default: false },
  },
  resetPasswordCode: {
    type: String,
    default: '',
    select: false,
  },
  resetPasswordExpire: {
    type: Date,
    select: false,
  },
  passwordVersion: { type: Number, default: 0 },
  emailChange: {
    type: new mongoose.Schema({
      email: String, originalEmail: String, codeHash: String,
      expiresAt: Date, passwordVersion: Number,
    }, { _id: false }),
    select: false,
  },
  accountStatus: {
    type: String,
    enum: ['active', 'suspended', 'pending_approval', 'rejected', 'deleted'],
    default: 'active',
  },
  statusNote: {
    type: String,
    default: '',
    maxlength: [500, 'Status note cannot be more than 500 characters'],
  },
}, {
  timestamps: true,
  toJSON: { transform: withRole },
  toObject: { transform: withRole },
})

// Admin user list filters on accountStatus and sorts by createdAt.
userSchema.index({ accountStatus: 1, createdAt: -1 })

// ---------------------------------------------------------------------------
// RBAC: UserRole is the single source of truth for a user's primary role.
//
// - `user.role` reads the primary role hydrated when the document was loaded;
//   assigning it stores the new primary UserRole row after the next save().
// - Every query result (hydrated or lean, including populate) gets `role`
//   filled in from UserRole, and a `role` condition in a query filter is
//   rewritten into an `_id` condition over UserRole, so callers keep using
//   `User.find({ role: 'teacher' })` and `user.role` as before.
// ---------------------------------------------------------------------------

function withRole(doc, ret) {
  if (typeof doc?.get === 'function') {
    const role = doc.$locals?.primaryRole
    if (role) ret.role = role
    else delete ret.role
  }
  return ret
}

userSchema.virtual('role')
  .get(function () { return this.$locals?.primaryRole })
  .set(function (value) {
    if (!ROLE_CODES.includes(value)) {
      this.invalidate('role', `\`${value}\` is not a valid enum value for path \`role\`.`, value, 'enum')
      return
    }
    this.$locals.primaryRole = value
    this.$locals.rbacRoleChanged = true
  })

userSchema.pre('validate', function () {
  if (this.isNew && !this.$locals.primaryRole) {
    this.$locals.primaryRole = 'student'
    this.$locals.rbacRoleChanged = true
  }
})

async function storePrimaryRole(doc) {
  if (!doc?.$locals?.rbacRoleChanged) return
  const role = doc.$locals.primaryRole || 'student'
  doc.$locals.primaryRole = role
  await syncPrimaryRole(doc._id, role)
  doc.$locals.rbacRoleChanged = false
}

userSchema.pre('save', function () {
  this.$locals.insertedBySave = this.isNew
})

// A failed write must fail the request: without the row the user has no role.
// A user inserted by this save is removed again so the email can be reused.
userSchema.post('save', async function (doc) {
  const inserted = doc.$locals?.insertedBySave === true
  if (doc?.$locals) doc.$locals.insertedBySave = false
  try {
    await storePrimaryRole(doc)
  } catch (error) {
    if (inserted) await discardUnsyncedUsers([doc._id], error)
    throw error
  }
})

userSchema.post('insertMany', async function (docs) {
  const list = (docs || []).filter(Boolean)
  for (let i = 0; i < list.length; i += 1) {
    const doc = list[i]
    if (doc.$locals && !doc.$locals.primaryRole) {
      doc.$locals.primaryRole = 'student'
      doc.$locals.rbacRoleChanged = true
    }
    try {
      await storePrimaryRole(doc)
    } catch (error) {
      // Users already stored keep their rows; the rest have none, so drop them.
      await discardUnsyncedUsers(list.slice(i).map(item => item._id), error)
      throw error
    }
  }
})

async function discardUnsyncedUsers(ids, cause) {
  try {
    await mongoose.model('User').collection.deleteMany({ _id: { $in: ids } })
  } catch (cleanupError) {
    cause.message = `${cause.message} (and removing the user without a role failed: ${cleanupError.message})`
  }
}

const ROLE_FILTER_HOOKS = [
  'find', 'findOne', 'countDocuments', 'distinct',
  'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace',
  'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany',
]
const ROLE_RESULT_HOOKS = ['find', 'findOne', 'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace']

const toCodeList = (value) => (Array.isArray(value) ? value : [value]).filter(v => typeof v === 'string')

// Turns one `role` condition into an `_id` condition over UserRole rows.
async function roleConditionToIdFilter(condition) {
  if (condition === null || typeof condition !== 'object' || condition instanceof RegExp) {
    return { _id: { $in: await userIdsWithPrimaryRole(toCodeList(condition)) } }
  }
  const parts = []
  for (const [op, value] of Object.entries(condition)) {
    if (op === '$eq' || op === '$in') {
      parts.push({ _id: { $in: await userIdsWithPrimaryRole(toCodeList(value)) } })
    } else if (op === '$ne' || op === '$nin') {
      parts.push({ _id: { $nin: await userIdsWithPrimaryRole(toCodeList(value)) } })
    } else if (op === '$exists') {
      const ids = await userIdsWithPrimaryRole(ROLE_CODES)
      parts.push({ _id: value ? { $in: ids } : { $nin: ids } })
    } else {
      throw new Error(`Unsupported operator ${op} on User.role; roles live in UserRole`)
    }
  }
  return parts.length === 1 ? parts[0] : { $and: parts }
}

async function translateRoleFilter(filter) {
  if (!filter || typeof filter !== 'object') return filter
  for (const key of ['$and', '$or', '$nor']) {
    if (Array.isArray(filter[key])) {
      filter[key] = await Promise.all(filter[key].map(translateRoleFilter))
    }
  }
  if (Object.prototype.hasOwnProperty.call(filter, 'role')) {
    const condition = filter.role
    delete filter.role
    filter.$and = [...(filter.$and || []), await roleConditionToIdFilter(condition)]
  }
  return filter
}

const ROLE_UPDATE_HOOKS = ['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'replaceOne']

// Query updates cannot change a role (strict mode would silently drop it).
userSchema.pre(ROLE_UPDATE_HOOKS, function () {
  const update = this.getUpdate() || {}
  const writesRole = Object.prototype.hasOwnProperty.call(update, 'role')
    || Object.values(update).some(part => part && typeof part === 'object' && !Array.isArray(part)
      && Object.prototype.hasOwnProperty.call(part, 'role'))
  if (writesRole) throw new Error('User.role cannot be changed by a query update; assign user.role and save()')
})

userSchema.pre(ROLE_FILTER_HOOKS, async function () {
  const filter = this.getFilter()
  const touchesRole = (f) => f && typeof f === 'object' && (Object.prototype.hasOwnProperty.call(f, 'role')
    || ['$and', '$or', '$nor'].some(key => Array.isArray(f[key]) && f[key].some(touchesRole)))
  if (!touchesRole(filter)) return
  this.setQuery(await translateRoleFilter(filter))
})

// Skip the lookup when an inclusive projection leaves `role` out.
function projectionWantsRole(projection) {
  if (!projection || typeof projection !== 'object') return true
  // `+field` only adds a select:false path; it does not make the projection inclusive.
  const entries = Object.entries(projection).filter(([key]) => key !== '_id' && !key.startsWith('+'))
  const inclusive = entries.some(([, v]) => v === 1 || v === true || (typeof v === 'object' && v !== null))
  if (!inclusive) return projection.role !== 0 && projection.role !== false
  return Object.prototype.hasOwnProperty.call(projection, 'role') && Boolean(projection.role)
}

export async function attachPrimaryRoles(results) {
  const list = (Array.isArray(results) ? results : [results]).filter(item => item && item._id)
  if (!list.length) return
  const roles = await primaryRoleCodesFor(list.map(item => item._id))
  for (const item of list) {
    const code = roles.get(String(item._id))
    if (typeof item.$locals === 'object' && typeof item.get === 'function') {
      item.$locals.primaryRole = code
    } else if (code) {
      item.role = code
    } else {
      delete item.role
    }
  }
}

userSchema.post(ROLE_RESULT_HOOKS, async function (result) {
  if (!result || !projectionWantsRole(this.projection())) return
  // findOneAndUpdate with includeResultMetadata returns { value, ok, ... }.
  const payload = result.value !== undefined && result.ok !== undefined && !result._id ? result.value : result
  await attachPrimaryRoles(payload)
})

// Hash password before saving
userSchema.pre('save', async function () {
  if (!this.isModified('password')) return
  if (!this.isNew) {
    // Compare-and-swap prevents two stale password changes issuing the same
    // version and leaving one of their sessions valid after the other change.
    const previousVersion = this.passwordVersion || 0
    this.$where = { ...this.$where, passwordVersion: previousVersion === 0 ? { $in: [0, null] } : previousVersion }
    this.resetPasswordCode = ''
    this.resetPasswordExpire = undefined
    this.emailChange = undefined
    for (const field of ['resetPasswordCode', 'resetPasswordExpire', 'emailChange']) this.markModified(field)
  }
  this.passwordVersion = this.isNew ? 1 : Math.max(1, this.passwordVersion || 0) + 1
  if (this.isNew && this.$locals.passwordAlreadyHashed) return
  const salt = await bcrypt.genSalt(10)
  this.password = await bcrypt.hash(this.password, salt)
})

userSchema.post('save', function () {
  if (this.$where?.passwordVersion !== undefined) this.$where.passwordVersion = this.passwordVersion
})

userSchema.post('save', function (error, doc, next) {
  if (error.name === 'DocumentNotFoundError' && doc?.$where?.passwordVersion !== undefined) {
    error.statusCode = 409
    error.message = 'Account changed during password update. Please sign in again.'
  }
  next(error)
})

// Only trusted registration code may transfer a stored hash. Regular create/save
// always hashes its input, even if a submitted password looks like a bcrypt hash.
userSchema.statics.createWithPasswordHash = async function (fields) {
  const user = new this(fields)
  user.$locals.passwordAlreadyHashed = true
  return user.save()
}

// Compare entered password with hashed password
userSchema.methods.matchPassword = async function (enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.password)
}

const User = mongoose.model('User', userSchema)
export default User
