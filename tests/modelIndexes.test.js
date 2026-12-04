import { describe, expect, it } from 'vitest'
import User from '../src/models/User.js'
import Class from '../src/models/Class.js'
import Enrollment from '../src/models/Enrollment.js'
import AILog from '../src/models/AILog.js'

// A-H13: admin user list filters on accountStatus and sorts by createdAt;
// the class list scopes by teacher. Without these indexes both are collection scans.
const hasIndexOn = (schema, keys) => {
  const wanted = JSON.stringify(keys)
  return schema.indexes().some(([fields]) => JSON.stringify(fields) === wanted)
}

describe('model indexes backing the admin list queries', () => {
  it('users has a compound index for accountStatus + createdAt and no stored role path', () => {
    // Roles live in UserRole; a role filter is rewritten into an _id filter.
    expect(hasIndexOn(User.schema, { accountStatus: 1, createdAt: -1 })).toBe(true)
    expect(User.schema.path('role')).toBeUndefined()
  })

  it('classes has an index for teacher + status + createdAt', () => {
    expect(hasIndexOn(Class.schema, { teacher: 1, status: 1, createdAt: -1 })).toBe(true)
  })

  it('classes no longer carry a student roster (membership lives in Enrollment)', () => {
    expect(Class.schema.path('students')).toBeUndefined()
    expect(Class.schema.path('pendingStudents')).toBeUndefined()
    expect(hasIndexOn(Class.schema, { students: 1 })).toBe(false)
  })

  it('enrollments are unique per class and student', () => {
    const unique = Enrollment.schema.indexes().find(([fields]) => JSON.stringify(fields) === JSON.stringify({ class: 1, student: 1 }))
    expect(unique?.[1]?.unique).toBe(true)
  })

  it('enrollments are indexed for both membership directions', () => {
    expect(hasIndexOn(Enrollment.schema, { student: 1, status: 1 })).toBe(true)
    expect(hasIndexOn(Enrollment.schema, { class: 1, status: 1 })).toBe(true)
  })

  it('keeps the existing unique email index on users', () => {
    expect(hasIndexOn(User.schema, { email: 1 })).toBe(true)
  })

  it('indexes AILog by createdAt descending for admin AI logs sorting', () => {
    expect(hasIndexOn(AILog.schema, { createdAt: -1 })).toBe(true)
  })
})
