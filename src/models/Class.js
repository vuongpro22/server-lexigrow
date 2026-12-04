import mongoose from 'mongoose'

const classSchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Please add a class name'],
    trim: true,
    maxlength: [200, 'Class name cannot be more than 200 characters'],
  },
  description: {
    type: String,
    trim: true,
    default: '',
  },
  schedule: {
    type: String,
    trim: true,
    default: '',
  },
  status: {
    type: String,
    enum: ['active', 'draft', 'archived'],
    default: 'active',
  },
  teacher: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  code: {
    type: String,
    unique: true,
    sparse: true,
    trim: true,
  },
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
})

// Teacher dashboard and admin class list both scope by teacher then status.
classSchema.index({ teacher: 1, status: 1, createdAt: -1 })

// Membership lives in the Enrollment collection (class n-n student); a class
// keeps no roster array. Use enrollment.service.js to read or change it.

const Class = mongoose.model('Class', classSchema)
export default Class
