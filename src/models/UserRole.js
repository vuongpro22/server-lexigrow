import mongoose from 'mongoose'

/**
 * User assignment (NIST Core RBAC `UA`): which roles a user holds (n-n).
 *
 * `source: 'primary'` mirrors `User.role` and is rewritten whenever that field
 * changes. `source: 'grant'` is an extra role an admin gave on top of it.
 */
const userRoleSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  role: { type: mongoose.Schema.Types.ObjectId, ref: 'Role', required: true },
  source: { type: String, enum: ['primary', 'grant'], required: true, default: 'grant' },
  assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  assignedAt: { type: Date, default: Date.now },
}, { timestamps: true })

userRoleSchema.index({ user: 1, role: 1 }, { unique: true })
userRoleSchema.index({ role: 1 })

const UserRole = mongoose.model('UserRole', userRoleSchema)
export default UserRole
