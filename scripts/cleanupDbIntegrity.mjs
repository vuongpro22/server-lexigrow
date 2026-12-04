/**
 * Idempotent database integrity & normalization cleanup script.
 *
 * Addresses the remaining data hygiene issues on the database:
 *   1. Grant `teacher` role (`UserRole` source='grant') to active class owners
 *      whose primary role is not `teacher` (e.g. an admin who still owns classes).
 *   2. Normalize users with unknown legacy `role` values (e.g. `role: 'user'`)
 *      to `'student'` and ensure their primary `UserRole` row exists.
 *   3. Repair documents failing Mongoose schema validation:
 *      - `AIAnalysis.plagiarismDetails.plagiarismType` outside enum -> `'none'`
 *      - `AIAnalysis.overallScore` on 0-100 scale (> 10 and <= 100) -> `/ 10`
 *      - `Vocabulary` rows missing required `student` -> delete
 *      - `WordUsageEvidence` rows missing required `revisionId` -> delete
 *   4. $unset undeclared legacy fields from `users`, `vocabularies`,
 *      `learningsessions`, `aianalyses`, `subscriptionplans`.
 *   5. Drop empty scratch test collections (`test_a`, `test_c`,
 *      `test_standalone_check`) and stale roadmap indexes on `vocabularies`.
 *
 * Subscriptions are deliberately left alone: PAY-05 keeps active plans of
 * different tiers concurrent (the user falls back to the lower tier when the
 * higher one ends), and payment activation already expires same-tier rows.
 *
 * Usage (dry-run is the default and writes nothing):
 *   node scripts/cleanupDbIntegrity.mjs
 *   RUN_DB_INTEGRITY_CLEANUP=true node scripts/cleanupDbIntegrity.mjs --apply
 *   RUN_DB_INTEGRITY_CLEANUP=true node scripts/cleanupDbIntegrity.mjs --apply --keep-legacy-role
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { pathToFileURL } from 'node:url'
import Role from '../src/models/Role.js'
import UserRole from '../src/models/UserRole.js'
import { ROLE_CODES } from '../src/config/rbac.js'
import { ensureRbacCatalog, syncPrimaryRole } from '../src/services/rbac.service.js'

const { ObjectId } = mongoose.Types

const LEGACY_FIELDS_BY_COLLECTION = {
  users: [
    'isVerified', 'verificationCode', 'currentScore', 'emailSettings',
    'startDate', 'streak', 'targetScore', 'timezone', 'totalStudyDays', 'lastStudyDate',
  ],
  vocabularies: [
    'collocations', 'exampleEn', 'exampleVi', 'level', 'meaningEn', 'meaningVi',
    'phonetic', 'topic', 'wordFamily', 'roadmapTopicSlug', 'roadmapBatch',
    'isReadyForLearning', 'quizQuestions',
  ],
  learningsessions: ['roadmap', 'roadmapTopicSlug'],
  aianalyses: ['promptImpact'],
  subscriptionplans: ['isTrial', 'trialDays'],
}

const EMPTY_TEST_COLLECTIONS = ['test_a', 'test_c', 'test_standalone_check']
const LEGACY_MODELLESS_COLLECTIONS = [
  'aitokens',
  'contentgenerationjobs',
  'emaillogs',
  'questions',
  'studentroadmaps',
  'studyplans',
]
const STALE_VOCAB_INDEXES = [
  'topic_1',
  'roadmapTopicSlug_1',
  'student_1_roadmapTopicSlug_1_isReadyForLearning_1_masteryLevel_1',
]
const STALE_SUBSCRIPTION_INDEXES = ['user_1_isTrial_1']

export function emptyCleanupReport(apply) {
  return {
    mode: apply ? 'apply' : 'dry-run',
    classOwnerTeacherGrants: { needed: 0, granted: 0, users: [] },
    invalidRoleUsers: { found: 0, normalized: 0, users: [] },
    schemaRepairs: {
      aiAnalysisPlagiarismType: 0,
      aiAnalysisOverallScoreScale: 0,
      vocabularyMissingStudentDeleted: 0,
      wordUsageEvidenceMissingRevisionDeleted: 0,
    },
    undeclaredFieldsUnset: {},
    emptyTestCollections: { found: [], dropped: [] },
    staleVocabIndexes: { found: [], dropped: [] },
    staleSubscriptionIndexes: { found: [], dropped: [] },
    legacyModellessCollections: { found: [], dropped: [] },
  }
}

export async function runIntegrityCleanup({ apply = false, keepLegacyRole = true, dropModelless = false } = {}) {
  const db = mongoose.connection.db
  if (!db) throw new Error('runIntegrityCleanup needs an open mongoose connection')
  const report = emptyCleanupReport(apply)

  if (apply) await ensureRbacCatalog()

  const roles = await Role.find({ code: { $in: ROLE_CODES } }).select('_id code').lean()
  const roleIdByCode = new Map(roles.map(r => [r.code, r._id]))
  const codeByRoleId = new Map(roles.map(r => [String(r._id), r.code]))

  const users = await db.collection('users').find({}, { projection: { _id: 1, role: 1, accountStatus: 1 } }).toArray()
  const userRows = await UserRole.find({}).select('user role source').lean()
  const primaryCodeByUser = new Map()
  const allCodesByUser = new Map()
  for (const row of userRows) {
    const uid = String(row.user)
    const code = codeByRoleId.get(String(row.role))
    if (!code) continue
    if (!allCodesByUser.has(uid)) allCodesByUser.set(uid, new Set())
    allCodesByUser.get(uid).add(code)
    if (row.source === 'primary') primaryCodeByUser.set(uid, code)
  }

  // 1. Users with invalid legacy role or missing primary UserRole row
  for (const u of users) {
    const uid = String(u._id)
    const primary = primaryCodeByUser.get(uid)
    const legacyRole = u.role
    const hasInvalidLegacy = legacyRole !== undefined && !ROLE_CODES.includes(legacyRole)
    if (hasInvalidLegacy || !primary) {
      const targetRole = ROLE_CODES.includes(legacyRole) ? legacyRole : 'student'
      report.invalidRoleUsers.found += 1
      report.invalidRoleUsers.users.push({ user: uid, legacyRole: legacyRole ?? null, targetRole })
      if (apply) {
        await syncPrimaryRole(u._id, targetRole)
        if (keepLegacyRole) {
          await db.collection('users').updateOne({ _id: u._id }, { $set: { role: targetRole } })
        } else {
          await db.collection('users').updateOne({ _id: u._id }, { $unset: { role: '' } })
        }
        report.invalidRoleUsers.normalized += 1
        primaryCodeByUser.set(uid, targetRole)
        if (!allCodesByUser.has(uid)) allCodesByUser.set(uid, new Set())
        allCodesByUser.get(uid).add(targetRole)
      }
    }
  }

  // 2. Active class owners who do not hold the 'teacher' role
  const classes = await db.collection('classes').find({ status: 'active' }, { projection: { _id: 1, teacher: 1 } }).toArray()
  const classCountByTeacher = new Map()
  for (const cls of classes) {
    if (!cls.teacher) continue
    const tid = String(cls.teacher)
    classCountByTeacher.set(tid, (classCountByTeacher.get(tid) || 0) + 1)
  }
  const activeUserById = new Map(users.filter(u => u.accountStatus !== 'deleted').map(u => [String(u._id), u]))
  const teacherRoleId = roleIdByCode.get('teacher')
  for (const [tid, classCount] of classCountByTeacher) {
    if (!activeUserById.has(tid)) continue
    const held = allCodesByUser.get(tid) || new Set()
    const legacyRole = activeUserById.get(tid)?.role
    if (held.has('teacher') || legacyRole === 'teacher') continue
    report.classOwnerTeacherGrants.needed += 1
    report.classOwnerTeacherGrants.users.push({ user: tid, primaryRole: primaryCodeByUser.get(tid) || legacyRole || null, classCount })
    if (apply && teacherRoleId) {
      await UserRole.updateOne(
        { user: new ObjectId(tid), role: teacherRoleId },
        { $setOnInsert: { user: new ObjectId(tid), role: teacherRoleId, source: 'grant', assignedBy: null, assignedAt: new Date() } },
        { upsert: true },
      )
      report.classOwnerTeacherGrants.granted += 1
    }
  }

  // 3. Schema repairs
  const badPlagiarismFilter = {
    'plagiarismDetails.plagiarismType': { $exists: true, $nin: ['cross_student', 'none', null] },
  }
  report.schemaRepairs.aiAnalysisPlagiarismType = await db.collection('aianalyses').countDocuments(badPlagiarismFilter)
  if (apply && report.schemaRepairs.aiAnalysisPlagiarismType > 0) {
    await db.collection('aianalyses').updateMany(badPlagiarismFilter, {
      $set: { 'plagiarismDetails.plagiarismType': 'none' },
    })
  }

  const outOfScaleDocs = await db.collection('aianalyses')
    .find({ overallScore: { $gt: 10, $lte: 100 } }, { projection: { _id: 1, overallScore: 1 } })
    .toArray()
  report.schemaRepairs.aiAnalysisOverallScoreScale = outOfScaleDocs.length
  if (apply && outOfScaleDocs.length > 0) {
    await db.collection('aianalyses').bulkWrite(outOfScaleDocs.map(doc => ({
      updateOne: {
        filter: { _id: doc._id },
        update: { $set: { overallScore: Math.round((doc.overallScore / 10) * 10) / 10 } },
      },
    })))
  }

  const missingStudentVocabFilter = { $or: [{ student: { $exists: false } }, { student: null }] }
  report.schemaRepairs.vocabularyMissingStudentDeleted = await db.collection('vocabularies').countDocuments(missingStudentVocabFilter)
  if (apply && report.schemaRepairs.vocabularyMissingStudentDeleted > 0) {
    await db.collection('vocabularies').deleteMany(missingStudentVocabFilter)
  }

  const missingRevisionEvidenceFilter = { $or: [{ revisionId: { $exists: false } }, { revisionId: null }] }
  report.schemaRepairs.wordUsageEvidenceMissingRevisionDeleted = await db.collection('wordusageevidences').countDocuments(missingRevisionEvidenceFilter)
  if (apply && report.schemaRepairs.wordUsageEvidenceMissingRevisionDeleted > 0) {
    await db.collection('wordusageevidences').deleteMany(missingRevisionEvidenceFilter)
  }

  // 4. $unset undeclared legacy fields
  for (const [collName, fields] of Object.entries(LEGACY_FIELDS_BY_COLLECTION)) {
    const orFilter = fields.map(field => ({ [field]: { $exists: true } }))
    const count = await db.collection(collName).countDocuments({ $or: orFilter })
    report.undeclaredFieldsUnset[collName] = count
    if (apply && count > 0) {
      const unsetSpec = Object.fromEntries(fields.map(field => [field, '']))
      await db.collection(collName).updateMany({ $or: orFilter }, { $unset: unsetSpec })
    }
  }

  // 5. Drop empty test collections & stale vocabularies indexes
  const existingColls = new Set((await db.listCollections().toArray()).map(c => c.name))
  for (const name of EMPTY_TEST_COLLECTIONS) {
    if (!existingColls.has(name)) continue
    const count = await db.collection(name).countDocuments()
    if (count !== 0) continue
    report.emptyTestCollections.found.push(name)
    if (apply) {
      await db.collection(name).drop()
      report.emptyTestCollections.dropped.push(name)
    }
  }

  if (existingColls.has('vocabularies')) {
    const indexes = await db.collection('vocabularies').indexes()
    for (const idx of indexes) {
      if (!STALE_VOCAB_INDEXES.includes(idx.name)) continue
      report.staleVocabIndexes.found.push(idx.name)
      if (apply) {
        await db.collection('vocabularies').dropIndex(idx.name)
        report.staleVocabIndexes.dropped.push(idx.name)
      }
    }
  }

  if (existingColls.has('subscriptions')) {
    const indexes = await db.collection('subscriptions').indexes()
    for (const idx of indexes) {
      if (!STALE_SUBSCRIPTION_INDEXES.includes(idx.name)) continue
      report.staleSubscriptionIndexes.found.push(idx.name)
      if (apply) {
        await db.collection('subscriptions').dropIndex(idx.name)
        report.staleSubscriptionIndexes.dropped.push(idx.name)
      }
    }
  }

  // 6. Legacy modelless collections (dropped only when --drop-modelless is explicitly passed)
  for (const name of LEGACY_MODELLESS_COLLECTIONS) {
    if (!existingColls.has(name)) continue
    const docs = await db.collection(name).countDocuments()
    report.legacyModellessCollections.found.push({ name, docs })
    if (apply && dropModelless) {
      await db.collection(name).drop()
      report.legacyModellessCollections.dropped.push(name)
    }
  }

  return report
}

async function main() {
  const apply = process.argv.includes('--apply')
  const keepLegacyRole = !process.argv.includes('--unset-legacy-role')
  const dropModelless = process.argv.includes('--drop-modelless')
  if (apply && process.env.RUN_DB_INTEGRITY_CLEANUP !== 'true') {
    throw new Error('Set RUN_DB_INTEGRITY_CLEANUP=true together with --apply to write changes')
  }
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set')

  await mongoose.connect(process.env.MONGO_URI, apply ? {} : { autoIndex: false, autoCreate: false })
  try {
    const host = mongoose.connection.host
    const name = mongoose.connection.name
    console.log(`[cleanupDbIntegrity] ${apply ? 'APPLY' : 'DRY RUN'} on ${host}/${name}`)
    const report = await runIntegrityCleanup({ apply, keepLegacyRole, dropModelless })
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await mongoose.disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('[cleanupDbIntegrity] failed:', error.message)
    process.exitCode = 1
  })
}
