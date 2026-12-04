import mongoose from 'mongoose'

/** Permission assignment (NIST Core RBAC `PA`): which permission a role carries. */
const rolePermissionSchema = new mongoose.Schema({
  role: { type: mongoose.Schema.Types.ObjectId, ref: 'Role', required: true },
  permission: { type: mongoose.Schema.Types.ObjectId, ref: 'Permission', required: true },
}, { timestamps: true })

rolePermissionSchema.index({ role: 1, permission: 1 }, { unique: true })
rolePermissionSchema.index({ permission: 1 })

const RolePermission = mongoose.model('RolePermission', rolePermissionSchema)
export default RolePermission
