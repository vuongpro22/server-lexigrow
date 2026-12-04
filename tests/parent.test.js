import { vi, describe, it, expect, beforeEach } from 'vitest'

// Helper for mongoose query builder chain
const mockQuery = (val) => {
  const q = {
    populate: vi.fn().mockImplementation(() => q),
    select: vi.fn().mockImplementation(() => q),
    sort: vi.fn().mockImplementation(() => q),
    limit: vi.fn().mockImplementation(() => q),
    distinct: vi.fn().mockImplementation(() => q),
    lean: vi.fn().mockImplementation(() => q),
    then: (resolve) => resolve(val),
    catch: () => {}
  }
  return q
}

// Mock db connection
vi.mock('../src/models/Enrollment.js', async () => (await import('./helpers/fakeEnrollment.js')).enrollmentModule())
vi.mock('../src/config/db.js', () => ({
  default: vi.fn().mockImplementation(() => Promise.resolve())
}))

// Mock models
vi.mock('../src/models/User.js', () => ({
  default: {
    findById: vi.fn(),
    findOne: vi.fn(),
    find: vi.fn(),
    updateOne: vi.fn(),
  }
}))
vi.mock('../src/models/ChildLinkCode.js', () => ({
  default: {
    create: vi.fn(),
    deleteMany: vi.fn(),
    findOne: vi.fn(),
    findOneAndUpdate: vi.fn(),
    updateOne: vi.fn(),
  }
}))
vi.mock('../src/models/ParentStudentLink.js', () => ({
  default: {
    create: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
  }
}))
vi.mock('../src/models/Vocabulary.js', () => ({
  default: {
    countDocuments: vi.fn(),
    find: vi.fn(),
  }
}))
vi.mock('../src/models/WordUsageEvidence.js', () => ({
  default: {
    distinct: vi.fn(),
  }
}))
vi.mock('../src/models/Essay.js', () => ({
  default: {
    countDocuments: vi.fn(),
    find: vi.fn(),
  }
}))
vi.mock('../src/models/AIAnalysis.js', () => ({
  default: {
    find: vi.fn(),
  }
}))
vi.mock('../src/models/Alert.js', () => ({
  default: {
    find: vi.fn(),
    findOne: vi.fn(),
  }
}))
vi.mock('../src/models/Class.js', () => ({
  default: {
    findOne: vi.fn(),
  }
}))
vi.mock('../src/models/WeeklyGoal.js', () => ({
  default: {
    findOne: vi.fn(),
  }
}))
vi.mock('../src/services/socket.service.js', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, syncParentLinkedRooms: vi.fn().mockResolvedValue(undefined) }
})
vi.mock('../src/services/masteryView.service.js', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, getMasteredWords: vi.fn() }
})

// Mock protect middleware to inject a mock req.user
vi.mock('../src/middleware/auth.middleware.js', () => ({
  optionalAuth: (req, res, next) => next(),
  protect: (req, res, next) => {
    req.user = { _id: 'mock_parent_id', role: 'parent', name: 'Mock Parent' }
    next()
  },
  requirePermission: () => (req, res, next) => next(),
  authorize: () => (req, res, next) => {
    next()
  }
}))

import request from 'supertest'
import app from '../src/index.js'
import User from '../src/models/User.js'
import Vocabulary from '../src/models/Vocabulary.js'
import WordUsageEvidence from '../src/models/WordUsageEvidence.js'
import Essay from '../src/models/Essay.js'
import AIAnalysis from '../src/models/AIAnalysis.js'
import Alert from '../src/models/Alert.js'
import Class from '../src/models/Class.js'
import WeeklyGoal from '../src/models/WeeklyGoal.js'
import ChildLinkCode from '../src/models/ChildLinkCode.js'
import ParentStudentLink from '../src/models/ParentStudentLink.js'
import { getMasteredWords } from '../src/services/masteryView.service.js'
import { syncParentLinkedRooms } from '../src/services/socket.service.js'

describe('Parent API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getMasteredWords.mockResolvedValue(new Set())
    Vocabulary.find.mockReset()
    Vocabulary.find.mockImplementation(() => mockQuery([]))
    WordUsageEvidence.distinct.mockReset()
    WordUsageEvidence.distinct.mockResolvedValue([])
  })

  it('should generate a one-time child link code without storing the raw code', async () => {
    ChildLinkCode.deleteMany.mockResolvedValue({ deletedCount: 0 })
    ChildLinkCode.create.mockResolvedValue({ _id: 'code_id' })

    const res = await request(app)
      .post('/api/parent/link-code')
      .expect(201)

    expect(res.body.success).toBe(true)
    expect(res.body.data.code).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/)
    expect(ChildLinkCode.create).toHaveBeenCalledWith(expect.objectContaining({
      student: 'mock_parent_id',
      codeHash: expect.not.stringContaining(res.body.data.code),
    }))
  })

  it('should return active guardians linked to the current student', async () => {
    ParentStudentLink.find.mockReturnValue(mockQuery([
      {
        _id: 'link_id',
        parent: {
          _id: 'guardian_id',
          name: 'Mock Guardian',
          email: 'guardian@example.com',
          avatar: 'avatar.png',
        },
        relationship: 'guardian',
        linkedAt: new Date('2026-07-20T10:00:00.000Z'),
      },
    ]))

    const res = await request(app)
      .get('/api/parent/guardians')
      .expect(200)

    expect(ParentStudentLink.find).toHaveBeenCalledWith({
      student: 'mock_parent_id',
      status: 'active',
    })
    expect(res.body.data).toEqual([
      expect.objectContaining({
        linkId: 'link_id',
        relationship: 'guardian',
        parent: expect.objectContaining({
          name: 'Mock Guardian',
          email: 'gua***@example.com',
        }),
      }),
    ])
  })

  it('should let the current student revoke a guardian link', async () => {
    const linkMock = {
      parent: 'guardian_id',
      status: 'active',
      revokedAt: null,
      revokedBy: null,
      save: vi.fn().mockResolvedValue(true),
    }
    ParentStudentLink.findOne.mockResolvedValue(linkMock)
    User.updateOne.mockResolvedValue({ modifiedCount: 1 })

    const res = await request(app)
      .delete('/api/parent/guardians/link_id')
      .expect(200)

    expect(ParentStudentLink.findOne).toHaveBeenCalledWith({
      _id: 'link_id',
      student: 'mock_parent_id',
      status: 'active',
    })
    expect(linkMock.status).toBe('revoked')
    expect(linkMock.revokedBy).toBe('mock_parent_id')
    expect(linkMock.save).toHaveBeenCalled()
    // ParentStudentLink is the only relationship record: no User array writes.
    expect(User.updateOne).not.toHaveBeenCalled()
    expect(res.body.message).toBe('Guardian access removed successfully')
  })

  it('should successfully link a student using a one-time code', async () => {
    const studentMock = {
      _id: 'mock_student_id',
      name: 'Mock Child',
      role: 'student',
      avatar: '',
      englishLevel: 'B1',
    }
    const linkMock = {
      _id: 'link_id',
      relationship: 'guardian',
    }

    ChildLinkCode.findOneAndUpdate.mockResolvedValue({
      _id: 'code_id',
      student: 'mock_student_id',
    })
    User.findOne.mockResolvedValue(studentMock)
    ParentStudentLink.findOne.mockResolvedValue(null)
    ParentStudentLink.create.mockResolvedValue(linkMock)
    User.updateOne.mockResolvedValue({ modifiedCount: 1 })

    const res = await request(app)
      .post('/api/parent/link')
      .send({ linkCode: 'ABCD2345', relationship: 'guardian' })
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(res.body.message).toContain('Successfully linked with student')
    expect(ParentStudentLink.create).toHaveBeenCalledWith({
      parent: 'mock_parent_id',
      student: 'mock_student_id',
      relationship: 'guardian',
    })
    expect(User.updateOne).not.toHaveBeenCalled()
  })

  it('treats a double-submit from the same parent as an idempotent success', async () => {
    ChildLinkCode.findOneAndUpdate.mockResolvedValue(null)
    ChildLinkCode.findOne.mockResolvedValue({
      _id: 'code_id',
      student: 'mock_student_id',
      usedBy: 'mock_parent_id',
      usedAt: new Date(),
    })
    User.findOne.mockResolvedValue({
      _id: 'mock_student_id',
      name: 'Mock Child',
      role: 'student',
      avatar: '',
      englishLevel: 'B1',
    })
    ParentStudentLink.findOne.mockResolvedValue({
      _id: 'link_id',
      relationship: 'mother',
      status: 'active',
    })
    User.updateOne.mockResolvedValue({ modifiedCount: 1 })

    const res = await request(app)
      .post('/api/parent/link')
      .send({ linkCode: 'ABCD2345', relationship: 'guardian' })
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(res.body.data.linkId).toBe('link_id')
    expect(res.body.data.relationship).toBe('mother')
    expect(ParentStudentLink.create).not.toHaveBeenCalled()
    expect(User.updateOne).not.toHaveBeenCalled()
  })

  it('returns 409 while the first identical link request is still processing', async () => {
    ChildLinkCode.findOneAndUpdate.mockResolvedValue(null)
    ChildLinkCode.findOne.mockResolvedValue({
      _id: 'code_id',
      student: 'mock_student_id',
      usedBy: 'mock_parent_id',
      usedAt: new Date(),
    })
    User.findOne.mockResolvedValue({
      _id: 'mock_student_id',
      name: 'Mock Child',
      role: 'student',
    })
    ParentStudentLink.findOne.mockResolvedValue(null)

    const res = await request(app)
      .post('/api/parent/link')
      .send({ linkCode: 'ABCD2345' })
      .expect(409)

    expect(res.body.success).toBe(false)
    expect(res.body.error).toContain('already being processed')
  })

  it('waits for a nearly simultaneous first request and returns its link', async () => {
    ChildLinkCode.findOneAndUpdate.mockResolvedValue(null)
    ChildLinkCode.findOne.mockResolvedValue({
      _id: 'code_id',
      student: 'mock_student_id',
      usedBy: 'mock_parent_id',
      usedAt: new Date(),
    })
    User.findOne.mockResolvedValue({
      _id: 'mock_student_id',
      name: 'Mock Child',
      role: 'student',
      avatar: '',
      englishLevel: 'B1',
    })
    ParentStudentLink.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        _id: 'link_id',
        relationship: 'guardian',
        status: 'active',
      })
    User.updateOne.mockResolvedValue({ modifiedCount: 1 })

    const res = await request(app)
      .post('/api/parent/link')
      .send({ linkCode: 'ABCD2345' })
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(res.body.data.linkId).toBe('link_id')
    expect(ParentStudentLink.create).not.toHaveBeenCalled()
  })

  it('does not release the code after the link was created but a later step failed', async () => {
    ChildLinkCode.findOneAndUpdate.mockResolvedValue({
      _id: 'code_id',
      student: 'mock_student_id',
    })
    User.findOne.mockResolvedValue({
      _id: 'mock_student_id',
      name: 'Mock Child',
      role: 'student',
    })
    ParentStudentLink.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: 'link_id', status: 'active', relationship: 'guardian' })
    ParentStudentLink.create.mockResolvedValue({ _id: 'link_id', relationship: 'guardian' })
    // The link row exists; the room sync that follows it fails.
    syncParentLinkedRooms.mockRejectedValueOnce(new Error('temporary write failure'))

    await request(app)
      .post('/api/parent/link')
      .send({ linkCode: 'ABCD2345' })
      .expect(500)

    expect(ChildLinkCode.updateOne).not.toHaveBeenCalled()
  })

  it('reuses the link row created by a concurrent approval request', async () => {
    ChildLinkCode.findOneAndUpdate.mockResolvedValue({
      _id: 'code_id',
      student: 'mock_student_id',
    })
    User.findOne.mockResolvedValue({
      _id: 'mock_student_id',
      name: 'Mock Child',
      role: 'student',
    })
    const existingLink = {
      _id: 'link_existing',
      relationship: 'guardian',
      status: 'active',
      save: vi.fn().mockResolvedValue(true),
    }
    ParentStudentLink.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingLink)
    ParentStudentLink.create.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: 11000 }))
    User.updateOne.mockResolvedValue({ modifiedCount: 1 })

    const res = await request(app)
      .post('/api/parent/link')
      .send({ linkCode: 'ABCD2345', relationship: 'father' })
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(res.body.data.linkId).toBe('link_existing')
    expect(existingLink.relationship).toBe('father')
    expect(existingLink.save).toHaveBeenCalled()
  })

  it('should revoke only the selected child relationship', async () => {
    const linkMock = {
      status: 'active',
      revokedAt: null,
      revokedBy: null,
      save: vi.fn().mockResolvedValue(true),
    }
    ParentStudentLink.findOne.mockResolvedValue(linkMock)
    User.updateOne.mockResolvedValue({ modifiedCount: 1 })

    const res = await request(app)
      .delete('/api/parent/children/mock_student_id/link')
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(linkMock.status).toBe('revoked')
    expect(linkMock.revokedBy).toBe('mock_parent_id')
    expect(User.updateOne).not.toHaveBeenCalled()
    expect(syncParentLinkedRooms).toHaveBeenCalledWith('mock_parent_id', { revokedStudentId: 'mock_student_id' })
  })

  it('should get linked children list', async () => {
    const child = {
      _id: 'mock_student_id',
      name: 'Mock Child',
      email: 'child@example.com',
      englishLevel: 'B1',
    }
    ParentStudentLink.find.mockReturnValue(mockQuery([
      { student: child, relationship: 'mother' },
    ]))
    getMasteredWords.mockResolvedValue(new Set(['alpha', 'beta']))
    // Learned-word counts: 6 in the current week, 3 in the previous week.
    const monday = new Date()
    monday.setDate(monday.getDate() + (monday.getDay() === 0 ? -6 : 1 - monday.getDay()))
    monday.setHours(0, 0, 0, 0)
    Vocabulary.find.mockImplementation(query => {
      const count = query.createdAt.$lte < monday ? 3 : 6
      return mockQuery(Array.from({ length: count }, (_, i) => ({ word: `word_${count}_${i}`, reviewCount: 1 })))
    })
    Essay.find
      .mockReturnValueOnce(mockQuery([
        { _id: 'essay_new', title: 'Recent Essay', status: 'reviewed', submittedAt: new Date('2026-07-20') },
        { _id: 'essay_old', title: 'Older Essay', status: 'reviewed', submittedAt: new Date('2026-07-10') },
      ]))
      .mockReturnValueOnce(mockQuery([]))
    Alert.find.mockReturnValue(mockQuery([
      { _id: 'alert_id', type: 'warning', metric: 'vocabulary_stagnation' },
    ]))
    WeeklyGoal.findOne.mockReturnValue(mockQuery({
      _id: 'goal_id',
      goals: [
        { label: 'New Words', target: 10, current: 0 },
        { label: 'Essays Written', target: 2, current: 0 },
      ],
    }))
    Class.findOne.mockReturnValue(mockQuery({
      name: 'English B1',
      teacher: { name: 'Ms. Taylor' },
    }))
    AIAnalysis.find.mockReturnValue(mockQuery([
      { essay: { toString: () => 'essay_new' }, overallScore: 8.2 },
      { essay: { toString: () => 'essay_old' }, overallScore: 7.4 },
    ]))

    const res = await request(app)
      .get('/api/parent/children')
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(ParentStudentLink.find).toHaveBeenCalledWith({
      parent: 'mock_parent_id',
      status: 'active',
    })
    expect(Essay.find).toHaveBeenCalledWith(expect.objectContaining({
      student: 'mock_student_id',
      status: { $in: ['submitted', 'reviewed', 'needs_revision'] },
    }))
    expect(res.body.data.length).toBe(1)
    expect(res.body.data[0].name).toBe('Mock Child')
    expect(res.body.data[0]).toEqual(expect.objectContaining({
      overallStatus: 'watch',
      wordsThisWeek: 6,
      wordsChange: 3,
      masteredWords: 2,
      latestScore: 8.2,
      scoreChange: 0.8,
      activeAlertCount: 1,
      unreadAlertCount: 1,
      goalCompletionRate: 30,
      className: 'English B1',
      teacherName: 'Ms. Taylor',
    }))
  })

  it('should get current weekly goals for a linked child', async () => {
    ParentStudentLink.findOne.mockResolvedValue({ _id: 'link_id', status: 'active' })
    WeeklyGoal.findOne.mockReturnValue(mockQuery({
      _id: 'goal_id',
      goals: [{ label: 'New Words', target: 20, current: 0 }],
    }))
    Vocabulary.find.mockReturnValueOnce(
      mockQuery(Array.from({ length: 8 }, (_, i) => ({ word: `word_${i}`, reviewCount: 1 })))
    )
    Essay.find.mockReturnValue(mockQuery([]))

    const res = await request(app)
      .get('/api/parent/children/mock_student_id/goals')
      .expect(200)

    expect(res.body.data.configured).toBe(true)
    expect(res.body.data.completionRate).toBe(40)
    expect(res.body.data.goals[0]).toEqual(expect.objectContaining({ current: 8, target: 20 }))
  })

  it('should get progress overview of a child', async () => {
    const childMock = {
      _id: 'mock_student_id',
      name: 'Mock Child',
      email: 'student@example.com',
      englishLevel: 'B1'
    }
    ParentStudentLink.findOne.mockResolvedValue({ _id: 'link_id', status: 'active' })
    User.findById.mockReturnValueOnce(mockQuery(childMock))

    Vocabulary.countDocuments.mockResolvedValueOnce(15) // totalVocab
    for (const count of [0, 1, 2, 3, 4, 5]) {
      Vocabulary.find.mockReturnValueOnce(
        mockQuery(Array.from({ length: count }, (_, i) => ({ word: `week_${count}_${i}`, reviewCount: 1 })))
      )
    }
    Essay.countDocuments.mockResolvedValueOnce(4)       // totalEssays
    Essay.find.mockReturnValueOnce(mockQuery(['essay1', 'essay2']))
    AIAnalysis.find.mockReturnValueOnce(mockQuery([
      { scores: { vocabularyDiversity: 0.65 } },
      { scores: { vocabularyDiversity: 0.75 } }
    ]))

    const res = await request(app)
      .get('/api/parent/children/mock_student_id/progress')
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(Essay.countDocuments).toHaveBeenCalledWith({
      student: 'mock_student_id',
      status: { $in: ['submitted', 'reviewed', 'needs_revision'] },
    })
    expect(Essay.find).toHaveBeenCalledWith({
      student: 'mock_student_id',
      status: { $in: ['submitted', 'reviewed', 'needs_revision'] },
    })
    expect(res.body.data.totalVocab).toBe(15)
    expect(res.body.data.avgTTR).toBe(0.7) // (0.65 + 0.75) / 2
    expect(res.body.data.englishLevel).toBe('B1')
    expect(res.body.data.weeklyVocabulary.map(week => week.count)).toEqual([0, 1, 2, 3, 4, 5])
    expect(res.body.data.weeklyVocabulary).toHaveLength(6)
    res.body.data.weeklyVocabulary.forEach(week => {
      expect(new Date(week.start).getDay()).toBe(1)
    })
  })

  it('should reject progress access for an unlinked student', async () => {
    ParentStudentLink.findOne.mockResolvedValue(null)

    const res = await request(app)
      .get('/api/parent/children/mock_student_id/progress')
      .expect(403)

    expect(res.body.success).toBe(false)
    expect(ParentStudentLink.findOne).toHaveBeenCalledWith({
      parent: 'mock_parent_id',
      student: 'mock_student_id',
      status: 'active',
    })
  })

  it('should get alerts of a child', async () => {
    ParentStudentLink.findOne.mockResolvedValue({ _id: 'link_id', status: 'active' })
    Alert.find.mockReturnValue(mockQuery([{
      _id: 'alert_id',
      title: 'Stagnant Vocabulary',
      metric: 'vocabulary_stagnation',
      detail: 'Học sinh đã không tích lũy thêm từ mới nào trong 4 tuần liên tiếp.',
      viewedByParents: [],
    }]))

    const res = await request(app)
      .get('/api/parent/children/mock_student_id/alerts')
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(res.body.data.length).toBe(1)
    expect(res.body.data[0].title).toBe('Stagnant Vocabulary')
    expect(res.body.data[0].detail).toBe('No new vocabulary was added for four consecutive weeks.')
    expect(res.body.data[0].isViewed).toBe(false)
  })

  it('should mark an alert as viewed only for the current parent', async () => {
    ParentStudentLink.findOne.mockResolvedValue({ _id: 'link_id', status: 'active' })
    const alertMock = {
      _id: 'alert_id',
      student: 'mock_student_id',
      viewedByParents: ['other_parent_id'],
      save: vi.fn().mockResolvedValue(true),
    }
    Alert.findOne.mockResolvedValue(alertMock)

    const res = await request(app)
      .patch('/api/parent/children/mock_student_id/alerts/alert_id/viewed')
      .expect(200)

    expect(res.body.data).toEqual({ alertId: 'alert_id', isViewed: true })
    expect(alertMock.viewedByParents).toEqual(['other_parent_id', 'mock_parent_id'])
    expect(alertMock.save).toHaveBeenCalledTimes(1)
  })

  it('should get essays of a child', async () => {
    ParentStudentLink.findOne.mockResolvedValue({ _id: 'link_id', status: 'active' })
    const essayQuery = mockQuery([{
      _id: 'essay_id',
      title: 'My Holiday',
      assignment: {
        _id: 'assignment_id',
        title: 'Holiday Writing',
        dueDate: '2026-08-01T10:00:00.000Z',
        status: 'active',
      },
    }])
    Essay.find.mockReturnValue(essayQuery)
    AIAnalysis.find.mockReturnValue(mockQuery([{
      essay: { toString: () => 'essay_id' },
      overallScore: 8.2,
    }]))

    const res = await request(app)
      .get('/api/parent/children/mock_student_id/essays')
      .expect(200)

    expect(res.body.success).toBe(true)
    expect(Essay.find).toHaveBeenCalledWith({
      student: 'mock_student_id',
      status: { $in: ['submitted', 'reviewed', 'needs_revision'] },
    })
    expect(res.body.data.length).toBe(1)
    expect(res.body.data[0].title).toBe('My Holiday')
    expect(res.body.data[0].assignment.dueDate).toBe('2026-08-01T10:00:00.000Z')
    expect(res.body.data[0].analysis.overallScore).toBe(8.2)
    expect(essayQuery.populate).toHaveBeenCalledWith('assignment', 'title dueDate status')
  })

  it('denies access from a stale User.children entry after the link is revoked', async () => {
    User.findById.mockReturnValue(mockQuery({
      _id: 'mock_parent_id',
      children: ['mock_student_id'],
    }))
    ParentStudentLink.findOne.mockResolvedValue(null)

    const res = await request(app)
      .get('/api/parent/children/mock_student_id/essays')
      .expect(403)

    expect(res.body.success).toBe(false)
    expect(Essay.find).not.toHaveBeenCalled()
    expect(ParentStudentLink.findOne).toHaveBeenCalledWith({
      parent: 'mock_parent_id',
      student: 'mock_student_id',
      status: 'active',
    })
  })
})
