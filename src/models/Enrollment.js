import mongoose from 'mongoose'

/**
 * Associative entity between Class and a student User (n-n).
 *
 * One document per (class, student) pair is the only record of who belongs to
 * a class. A join request is `pending`, a member is `active`, and a member who
 * left or was rejected keeps the row as `removed` so the history survives.
 */
export const ENROLLMENT_STATUSES = ['pending', 'active', 'removed']

const enrollmentSchema = new mongoose.Schema({
  class: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Class',
    required: true,
  },
  student: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  status: {
    type: String,
    enum: ENROLLMENT_STATUSES,
    required: true,
    default: 'pending',
  },
  requestedAt: { type: Date, default: null },
  joinedAt: { type: Date, default: null },
  removedAt: { type: Date, default: null },
  approvedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
}, { timestamps: true })

// A student has at most one membership row per class.
enrollmentSchema.index({ class: 1, student: 1 }, { unique: true })
// "Which classes is this student in?" and "who is in this class?".
enrollmentSchema.index({ student: 1, status: 1 })
enrollmentSchema.index({ class: 1, status: 1 })

const Enrollment = mongoose.model('Enrollment', enrollmentSchema)
export default Enrollment
