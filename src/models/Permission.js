import mongoose from 'mongoose'

/** RBAC permission (NIST Core RBAC `PRMS`), coded as `<resource>:<action>`. */
const permissionSchema = new mongoose.Schema({
  code: {
    type: String,
    required: true,
    trim: true,
    match: [/^[a-z_]+:[a-z_]+$/, 'Permission code must look like resource:action'],
  },
  description: { type: String, default: '' },
}, { timestamps: true })

permissionSchema.index({ code: 1 }, { unique: true })

const Permission = mongoose.model('Permission', permissionSchema)
export default Permission
