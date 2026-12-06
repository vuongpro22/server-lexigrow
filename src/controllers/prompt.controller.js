import mongoose from 'mongoose'
import SystemPrompt from '../models/SystemPrompt.js'
import Class from '../models/Class.js'
import {
  analyzeEssay,
  applyGradingGuardrails,
  verifyTargetWordEvidence,
} from '../services/ai.service.js'
import {
  buildPromptScopeFilter,
  DEFAULT_PROMPT_SCOPE_FILTER,
} from '../services/systemPrompt.service.js'
import ErrorResponse from '../utils/ErrorResponse.js'
import asyncHandler from '../utils/asyncHandler.js'
import { logAction } from '../utils/auditLogger.js'

const CLASS_POPULATE_FIELDS = 'name code status'

async function resolveTeacherClassId(rawClassId, teacherId) {
  if (rawClassId === undefined) {
    return { provided: false, classId: undefined }
  }
  if (rawClassId === null || rawClassId === '') {
    return { provided: true, classId: null }
  }
  if (!mongoose.Types.ObjectId.isValid(rawClassId)) {
    throw new ErrorResponse('Invalid class ID', 400)
  }
  const cls = await Class.findOne({ _id: rawClassId, teacher: teacherId }).select('_id name')
  if (!cls) {
    throw new ErrorResponse('Class not found', 404)
  }
  return { provided: true, classId: cls._id }
}

/**
 * @desc    Create a new prompt
 * @route   POST /api/prompts
 * @access  Private (teacher)
 */
export const createPrompt = asyncHandler(async (req, res) => {
  const { name, category, template } = req.body
  const rawClassId = req.body.classId !== undefined ? req.body.classId : req.body.class
  const { classId } = await resolveTeacherClassId(rawClassId, req.user._id)

  const prompt = await SystemPrompt.create({
    name,
    category,
    template,
    teacher: req.user._id,
    class: classId ?? null,
  })
  await prompt.populate('class', CLASS_POPULATE_FIELDS)

  await logAction(req.user._id, 'CREATE_PROMPT', 'SystemPrompt', prompt._id, {
    name,
    category,
    classId: prompt.class?._id || null,
  })

  res.status(201).json({ success: true, data: prompt })
})

/**
 * @desc    Get all prompts for teacher
 * @route   GET /api/prompts
 * @access  Private (teacher)
 */
export const getPrompts = asyncHandler(async (req, res) => {
  const filter = { teacher: req.user._id }
  if (req.query.classId === 'default' || req.query.classId === 'null') {
    Object.assign(filter, DEFAULT_PROMPT_SCOPE_FILTER)
  } else if (req.query.classId) {
    if (!mongoose.Types.ObjectId.isValid(req.query.classId)) {
      throw new ErrorResponse('Invalid class ID', 400)
    }
    filter.class = req.query.classId
  }

  const prompts = await SystemPrompt.find(filter)
    .populate('class', CLASS_POPULATE_FIELDS)
    .sort({ updatedAt: -1 })

  res.status(200).json({ success: true, count: prompts.length, data: prompts })
})

/**
 * @desc    Get single prompt
 * @route   GET /api/prompts/:id
 * @access  Private (teacher)
 */
export const getPrompt = asyncHandler(async (req, res) => {
  const prompt = await SystemPrompt.findOne({ _id: req.params.id, teacher: req.user._id })
    .populate('class', CLASS_POPULATE_FIELDS)
  if (!prompt) throw new ErrorResponse('Prompt not found', 404)

  res.status(200).json({ success: true, data: prompt })
})

/**
 * @desc    Update prompt
 * @route   PUT /api/prompts/:id
 * @access  Private (teacher)
 */
export const updatePrompt = asyncHandler(async (req, res) => {
  const prompt = await SystemPrompt.findOne({ _id: req.params.id, teacher: req.user._id })
  if (!prompt) throw new ErrorResponse('Prompt not found', 404)

  const { name, category, template, status } = req.body
  const rawClassId = req.body.classId !== undefined ? req.body.classId : req.body.class
  const { provided: hasClassUpdate, classId } = await resolveTeacherClassId(rawClassId, req.user._id)

  if (name) prompt.name = name
  if (category) prompt.category = category
  if (template) prompt.template = template
  if (status) prompt.status = status
  if (hasClassUpdate) prompt.class = classId

  // Keep at most one active prompt per teacher + class scope
  if (prompt.status === 'active') {
    await SystemPrompt.updateMany(
      { ...buildPromptScopeFilter(req.user._id, prompt.class || null), _id: { $ne: prompt._id } },
      { $set: { status: 'draft' } }
    )
  }

  await prompt.save()
  await prompt.populate('class', CLASS_POPULATE_FIELDS)

  await logAction(req.user._id, 'UPDATE_PROMPT', 'SystemPrompt', prompt._id, {
    name: prompt.name,
    category: prompt.category,
    classId: prompt.class?._id || null,
  })

  res.status(200).json({ success: true, data: prompt })
})

/**
 * @desc    Delete prompt
 * @route   DELETE /api/prompts/:id
 * @access  Private (teacher)
 */
export const deletePrompt = asyncHandler(async (req, res) => {
  const prompt = await SystemPrompt.findOne({ _id: req.params.id, teacher: req.user._id })
  if (!prompt) throw new ErrorResponse('Prompt not found', 404)

  await prompt.deleteOne()

  await logAction(req.user._id, 'DELETE_PROMPT', 'SystemPrompt', req.params.id, { name: prompt.name })

  res.status(200).json({ success: true, message: 'Prompt deleted' })
})

/**
 * @desc    Set prompt as active (deactivate other prompts in the same teacher + class scope)
 * @route   POST /api/prompts/:id/activate
 * @access  Private (teacher)
 */
export const activatePrompt = asyncHandler(async (req, res) => {
  const prompt = await SystemPrompt.findOne({ _id: req.params.id, teacher: req.user._id })
  if (!prompt) throw new ErrorResponse('Prompt not found', 404)

  // Deactivate other prompts in the same scope (either the same class or default all-classes scope)
  await SystemPrompt.updateMany(
    { ...buildPromptScopeFilter(req.user._id, prompt.class || null), _id: { $ne: prompt._id } },
    { $set: { status: 'draft' } }
  )

  // Activate this prompt
  prompt.status = 'active'
  await prompt.save()
  await prompt.populate('class', CLASS_POPULATE_FIELDS)

  await logAction(req.user._id, 'ACTIVATE_PROMPT', 'SystemPrompt', prompt._id, {
    name: prompt.name,
    classId: prompt.class?._id || null,
  })

  const scopeLabel = prompt.class?.name
    ? `class "${prompt.class.name}"`
    : 'all classes without a class-specific prompt'

  res.status(200).json({
    success: true,
    data: prompt,
    message: `"${prompt.name}" is now active for ${scopeLabel}.`,
  })
})

/**
 * @desc    Deactivate a prompt (set to draft)
 * @route   POST /api/prompts/:id/deactivate
 * @access  Private (teacher)
 */
export const deactivatePrompt = asyncHandler(async (req, res) => {
  const prompt = await SystemPrompt.findOne({ _id: req.params.id, teacher: req.user._id })
  if (!prompt) throw new ErrorResponse('Prompt not found', 404)

  prompt.status = 'draft'
  await prompt.save()
  await prompt.populate('class', CLASS_POPULATE_FIELDS)

  await logAction(req.user._id, 'DEACTIVATE_PROMPT', 'SystemPrompt', prompt._id, {
    name: prompt.name,
    classId: prompt.class?._id || null,
  })

  const fallbackMsg = prompt.class?.name
    ? `"${prompt.name}" deactivated for class "${prompt.class.name}". Default prompt will be used.`
    : `"${prompt.name}" deactivated. System default prompt will be used.`

  res.status(200).json({ success: true, data: prompt, message: fallbackMsg })
})

/**
 * @desc    Test prompt with sample text
 * @route   POST /api/prompts/:id/test
 * @access  Private (teacher)
 */
export const testPrompt = asyncHandler(async (req, res) => {
  const prompt = await SystemPrompt.findOne({ _id: req.params.id, teacher: req.user._id })
  if (!prompt) throw new ErrorResponse('Prompt not found', 404)

  const sampleText = req.body.sampleText || 'The rapid advancement of technology has significantly impacted modern education, transforming traditional pedagogical approaches and creating unprecedented opportunities for personalized learning experiences.'
  const language = req.body.language || 'en'
  const rawTargetWords = Array.isArray(req.body.targetWords)
    ? req.body.targetWords
    : (typeof req.body.targetWords === 'string' ? req.body.targetWords.split(',') : [])
  const targetWords = rawTargetWords.map((w) => String(w || '').trim()).filter(Boolean)
  const essayMeta = {
    title: typeof req.body.title === 'string' ? req.body.title.trim() : '',
    theme: typeof req.body.theme === 'string' ? req.body.theme.trim() : 'General',
    essayBrief: typeof req.body.essayBrief === 'string' ? req.body.essayBrief.trim() : '',
    sessionTopic: typeof req.body.promptTopic === 'string' ? req.body.promptTopic.trim() : '',
  }

  const result = await analyzeEssay(
    sampleText,
    prompt.template,
    '',
    targetWords.length > 0 ? { targetWords, weakWords: [] } : null,
    undefined,
    language,
    essayMeta,
  )

  if (result && !result.isFallback && result.scores) {
    const verifiedTargets = verifyTargetWordEvidence(result.targetWordEvaluations, sampleText)
    const hasPromptContext = Boolean(essayMeta.essayBrief || essayMeta.sessionTopic || (essayMeta.theme && essayMeta.theme !== 'General'))
    const guarded = applyGradingGuardrails(result.scores, {
      verifiedTargetWords: verifiedTargets,
      expectedTargetWords: targetWords,
      essayContent: sampleText,
      hasPromptContext,
    })
    result.targetWordEvaluations = verifiedTargets
    result.scores = guarded.scores
    result.overallScore = guarded.overallScore
  }

  // Update last used
  prompt.lastUsed = new Date()
  await prompt.save()

  res.status(200).json({ success: true, data: result })
})
