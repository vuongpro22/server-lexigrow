import mongoose from 'mongoose'

/** RBAC role (NIST Core RBAC `ROLES`). Rows are upserted from src/config/rbac.js. */
const roleSchema = new mongoose.Schema({
  code: { type: String, required: true, trim: true, lowercase: true },
  name: { type: String, required: true, trim: true },
  description: { type: String, default: '' },
}, { timestamps: true })

roleSchema.index({ code: 1 }, { unique: true })

const Role = mongoose.model('Role', roleSchema)
export default Role
