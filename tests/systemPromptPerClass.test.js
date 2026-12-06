import { beforeEach, describe, expect, it, vi } from 'vitest'
import mongoose from 'mongoose'

vi.mock('../src/models/SystemPrompt.js', () => ({
  default: {
    findOne: vi.fn(),
    find: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
  },
}))

vi.mock('../src/models/Class.js', () => ({
  default: {
    findOne: vi.fn(),
  },
}))

vi.mock('../src/services/ai.service.js', () => ({
  analyzeEssay: vi.fn(),
  verifyTargetWordEvidence: vi.fn((evals) => evals || []),
  applyGradingGuardrails: vi.fn((scores) => ({ scores, overallScore: 8.2 })),
}))

vi.mock('../src/utils/auditLogger.js', () => ({
  logAction: vi.fn().mockResolvedValue(undefined),
}))

import SystemPrompt from '../src/models/SystemPrompt.js'
import Class from '../src/models/Class.js'
import {
  buildPromptScopeFilter,
  DEFAULT_PROMPT_SCOPE_FILTER,
  resolveActiveSystemPrompt,
} from '../src/services/systemPrompt.service.js'
import {
  activatePrompt,
  createPrompt,
  testPrompt,
  updatePrompt,
} from '../src/controllers/prompt.controller.js'
import { analyzeEssay } from '../src/services/ai.service.js'

const teacherId = new mongoose.Types.ObjectId().toString()
const classAId = new mongoose.Types.ObjectId().toString()
const classBId = new mongoose.Types.ObjectId().toString()
const promptId = new mongoose.Types.ObjectId().toString()

function mockRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  }
  return res
}

function sortableQuery(value) {
  return { sort: vi.fn().mockResolvedValue(value) }
}

describe('Per-class system prompts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('resolveActiveSystemPrompt', () => {
    it('returns class-specific active prompt before falling back to teacher default', async () => {
      const classPrompt = { _id: 'p-class', name: 'IELTS 6.5 Rubric', template: 'Strict IELTS', class: classAId }
      SystemPrompt.findOne.mockReturnValueOnce(sortableQuery(classPrompt))

      const result = await resolveActiveSystemPrompt({ teacherId, classId: classAId })

      expect(result).toBe(classPrompt)
      expect(SystemPrompt.findOne).toHaveBeenCalledTimes(1)
      expect(SystemPrompt.findOne).toHaveBeenCalledWith({
        teacher: teacherId,
        class: classAId,
        status: 'active',
      })
    })

    it('falls back to teacher default active prompt when class has no active prompt', async () => {
      const defaultPrompt = { _id: 'p-default', name: 'General Default', template: 'General feedback', class: null }
      SystemPrompt.findOne
        .mockReturnValueOnce(sortableQuery(null))
        .mockReturnValueOnce(sortableQuery(defaultPrompt))

      const result = await resolveActiveSystemPrompt({ teacherId, classId: classAId })

      expect(result).toBe(defaultPrompt)
      expect(SystemPrompt.findOne).toHaveBeenCalledTimes(2)
      expect(SystemPrompt.findOne).toHaveBeenNthCalledWith(2, {
        teacher: teacherId,
        status: 'active',
        ...DEFAULT_PROMPT_SCOPE_FILTER,
      })
    })

    it('queries only teacher default scope when classId is omitted', async () => {
      SystemPrompt.findOne.mockReturnValueOnce(sortableQuery(null))

      const result = await resolveActiveSystemPrompt({ teacherId })

      expect(result).toBeNull()
      expect(SystemPrompt.findOne).toHaveBeenCalledTimes(1)
      expect(SystemPrompt.findOne).toHaveBeenCalledWith({
        teacher: teacherId,
        status: 'active',
        ...DEFAULT_PROMPT_SCOPE_FILTER,
      })
    })
  })

  describe('prompt.controller class scoping', () => {
    it('creates a prompt assigned to a class owned by the teacher', async () => {
      Class.findOne.mockReturnValue({
        select: vi.fn().mockResolvedValue({ _id: classAId, name: 'IELTS 6.5' }),
      })
      const created = {
        _id: promptId,
        name: 'IELTS Strict',
        category: 'Scoring',
        template: 'Be strict',
        class: { _id: classAId, name: 'IELTS 6.5' },
        populate: vi.fn().mockResolvedValue(undefined),
      }
      SystemPrompt.create.mockResolvedValue(created)

      const req = {
        user: { _id: teacherId },
        body: { name: 'IELTS Strict', category: 'Scoring', template: 'Be strict', classId: classAId },
      }
      const res = mockRes()
      const next = vi.fn()

      await createPrompt(req, res, next)

      expect(next).not.toHaveBeenCalled()
      expect(Class.findOne).toHaveBeenCalledWith({ _id: classAId, teacher: teacherId })
      expect(SystemPrompt.create).toHaveBeenCalledWith({
        name: 'IELTS Strict',
        category: 'Scoring',
        template: 'Be strict',
        teacher: teacherId,
        class: classAId,
      })
      expect(res.status).toHaveBeenCalledWith(201)
    })

    it('rejects creating a prompt for a class not owned by the teacher', async () => {
      Class.findOne.mockReturnValue({
        select: vi.fn().mockResolvedValue(null),
      })

      const req = {
        user: { _id: teacherId },
        body: { name: 'Other Class', category: 'Feedback', template: 'Test', classId: classBId },
      }
      const res = mockRes()
      const next = vi.fn()

      await createPrompt(req, res, next)

      expect(SystemPrompt.create).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledTimes(1)
      expect(next.mock.calls[0][0].statusCode).toBe(404)
    })

    it('activates a class-specific prompt without deactivating prompts in other classes or default scope', async () => {
      const promptDoc = {
        _id: promptId,
        name: 'Class A Prompt',
        class: classAId,
        status: 'draft',
        save: vi.fn().mockResolvedValue(undefined),
        populate: vi.fn().mockImplementation(async () => {
          promptDoc.class = { _id: classAId, name: 'Class A' }
        }),
      }
      SystemPrompt.findOne.mockResolvedValue(promptDoc)
      SystemPrompt.updateMany.mockResolvedValue({ modifiedCount: 1 })

      const req = { user: { _id: teacherId }, params: { id: promptId } }
      const res = mockRes()
      const next = vi.fn()

      await activatePrompt(req, res, next)

      expect(next).not.toHaveBeenCalled()
      expect(SystemPrompt.updateMany).toHaveBeenCalledWith(
        { ...buildPromptScopeFilter(teacherId, classAId), _id: { $ne: promptId } },
        { $set: { status: 'draft' } }
      )
      expect(promptDoc.status).toBe('active')
      expect(res.status).toHaveBeenCalledWith(200)
    })

    it('deactivates conflicting active prompt in target class when moving an active prompt to another class', async () => {
      Class.findOne.mockReturnValue({
        select: vi.fn().mockResolvedValue({ _id: classBId, name: 'Class B' }),
      })
      const promptDoc = {
        _id: promptId,
        name: 'Movable Prompt',
        category: 'Feedback',
        template: 'Hello',
        class: classAId,
        status: 'active',
        save: vi.fn().mockResolvedValue(undefined),
        populate: vi.fn().mockResolvedValue(undefined),
      }
      SystemPrompt.findOne.mockResolvedValue(promptDoc)
      SystemPrompt.updateMany.mockResolvedValue({ modifiedCount: 1 })

      const req = {
        user: { _id: teacherId },
        params: { id: promptId },
        body: { classId: classBId },
      }
      const res = mockRes()
      const next = vi.fn()

      await updatePrompt(req, res, next)

      expect(next).not.toHaveBeenCalled()
      expect(promptDoc.class).toBe(classBId)
      expect(SystemPrompt.updateMany).toHaveBeenCalledWith(
        { ...buildPromptScopeFilter(teacherId, classBId), _id: { $ne: promptId } },
        { $set: { status: 'draft' } }
      )
      expect(res.status).toHaveBeenCalledWith(200)
    })

    it('forwards requested language, assignment brief, and target words when testing a prompt', async () => {
      const promptDoc = {
        _id: promptId,
        name: 'Beginner Class',
        template: 'Beginner A2 encouraging feedback',
        save: vi.fn().mockResolvedValue(undefined),
      }
      SystemPrompt.findOne.mockResolvedValue(promptDoc)
      analyzeEssay.mockResolvedValue({ overallScore: 8.2, scores: { grammarAccuracy: 8.2 } })

      const req = {
        user: { _id: teacherId },
        params: { id: promptId },
        body: {
          sampleText: 'Sample English essay text.',
          essayBrief: 'Explain why reading matters.',
          targetWords: ['knowledge', 'habit'],
          language: 'vi',
        },
      }
      const res = mockRes()
      const next = vi.fn()

      await testPrompt(req, res, next)

      expect(next).not.toHaveBeenCalled()
      expect(analyzeEssay).toHaveBeenCalledWith(
        'Sample English essay text.',
        'Beginner A2 encouraging feedback',
        '',
        { targetWords: ['knowledge', 'habit'], weakWords: [] },
        undefined,
        'vi',
        { title: '', theme: 'General', essayBrief: 'Explain why reading matters.', sessionTopic: '' }
      )
      expect(res.status).toHaveBeenCalledWith(200)
    })
  })
})
