import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import UserRole from '../src/models/UserRole.js'
import { ensureRbacCatalog, userHasRole } from '../src/services/rbac.service.js'
import { runIntegrityCleanup } from '../scripts/cleanupDbIntegrity.mjs'

const { ObjectId } = mongoose.Types

let mongo

beforeAll(async () => {
  mongo = await MongoMemoryServer.create()
  await mongoose.connect(mongo.getUri())
  await Promise.all(Object.values(mongoose.models).map(model => model.init()))
}, 120000)

afterAll(async () => {
  await mongoose.disconnect()
  if (mongo) await mongo.stop()
}, 30000)

beforeEach(async () => {
  await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({})))
  await ensureRbacCatalog()
})

describe('cleanupDbIntegrity', () => {
  it('grants teacher to non-teacher class owners, normalizes invalid roles, repairs schema errors and is idempotent', async () => {
    const db = mongoose.connection.db
    const adminOwnerId = new ObjectId()
    const weirdUserId = new ObjectId()
    const studentId = new ObjectId()
    const classId = new ObjectId()
    const planLowId = new ObjectId()
    const planHighId = new ObjectId()

    await db.collection('users').insertMany([
      { _id: adminOwnerId, name: 'Admin Owner', email: 'ao@x.test', role: 'admin', accountStatus: 'active', isVerified: true },
      { _id: weirdUserId, name: 'Weird User', email: 'w@x.test', role: 'user', accountStatus: 'active', targetScore: 500 },
      { _id: studentId, name: 'Student', email: 's@x.test', role: 'student', accountStatus: 'active' },
    ])
    await db.collection('classes').insertOne({
      _id: classId, name: 'SE18D01', teacher: adminOwnerId, status: 'active',
    })
    await db.collection('aianalyses').insertMany([
      { _id: new ObjectId(), essay: new ObjectId(), overallScore: 88, plagiarismDetails: { plagiarismType: 'ai_generated' }, promptImpact: 'old' },
    ])
    await db.collection('vocabularies').insertMany([
      { _id: new ObjectId(), word: 'orphan-seed', level: 'easy', topic: 'Office' },
      { _id: new ObjectId(), student: studentId, word: 'kept-word', level: 'easy', roadmapTopicSlug: 's1' },
    ])
    await db.collection('wordusageevidences').insertOne({
      _id: new ObjectId(), student: studentId, word: 'kept-word',
    })
    await db.collection('subscriptionplans').insertOne({
      _id: planLowId, slug: 'student-plus', name: 'Plus', tier: 'plus', targetRole: 'student', isTrial: false,
    })
    await db.collection('subscriptionplans').insertOne({
      _id: planHighId, slug: 'student-pro', name: 'Pro', tier: 'pro', targetRole: 'student',
    })
    const future = new Date(Date.now() + 86400000)
    await db.collection('subscriptions').insertMany([
      { _id: new ObjectId(), user: studentId, plan: planLowId, targetRole: 'student', status: 'active', endDate: future },
      { _id: new ObjectId(), user: studentId, plan: planHighId, targetRole: 'student', status: 'active', endDate: future },
    ])
    await db.collection('subscriptions').createIndex(
      { user: 1, isTrial: 1 },
      { name: 'user_1_isTrial_1', unique: true, partialFilterExpression: { isTrial: true } },
    )
    await db.createCollection('test_standalone_check')
    await db.collection('studyplans').insertOne({ title: 'legacy plan' })

    const dry = await runIntegrityCleanup({ apply: false })
    expect(dry.mode).toBe('dry-run')
    expect(dry.classOwnerTeacherGrants.needed).toBe(1)
    expect(dry.invalidRoleUsers.found).toBe(3) // none had UserRole rows yet
    expect(dry.schemaRepairs).toEqual({
      aiAnalysisPlagiarismType: 1,
      aiAnalysisOverallScoreScale: 1,
      vocabularyMissingStudentDeleted: 1,
      wordUsageEvidenceMissingRevisionDeleted: 1,
    })
    expect(dry.emptyTestCollections.found).toContain('test_standalone_check')
    expect(dry.staleSubscriptionIndexes.found).toContain('user_1_isTrial_1')
    expect(dry.legacyModellessCollections.found).toEqual([{ name: 'studyplans', docs: 1 }])
    expect(dry).not.toHaveProperty('duplicateActiveSubscriptions')

    const applied = await runIntegrityCleanup({ apply: true })
    expect(applied.classOwnerTeacherGrants.granted).toBe(1)
    expect(applied.staleSubscriptionIndexes.dropped).toContain('user_1_isTrial_1')
    expect(applied.legacyModellessCollections.dropped).toEqual([])
    expect(await db.collection('studyplans').countDocuments()).toBe(1)
    expect(await userHasRole({ _id: adminOwnerId, role: 'admin' }, 'teacher')).toBe(true)

    const droppedModelless = await runIntegrityCleanup({ apply: true, dropModelless: true })
    expect(droppedModelless.legacyModellessCollections.dropped).toContain('studyplans')
    expect((await db.listCollections({ name: 'studyplans' }).toArray())).toHaveLength(0)

    const weirdAfter = await db.collection('users').findOne({ _id: weirdUserId })
    expect(weirdAfter.role).toBe('student')
    expect(weirdAfter.targetScore).toBeUndefined()

    const aiAfter = await db.collection('aianalyses').findOne({})
    expect(aiAfter.overallScore).toBe(8.8)
    expect(aiAfter.plagiarismDetails.plagiarismType).toBe('none')
    expect(aiAfter.promptImpact).toBeUndefined()

    expect(await db.collection('vocabularies').countDocuments()).toBe(1)
    const vocabAfter = await db.collection('vocabularies').findOne({})
    expect(vocabAfter.roadmapTopicSlug).toBeUndefined()
    expect(await db.collection('wordusageevidences').countDocuments()).toBe(0)
    expect(await db.collection('subscriptions').countDocuments({ user: studentId, status: 'active' })).toBe(2) // PAY-05: plus + pro stay concurrent

    const second = await runIntegrityCleanup({ apply: true })
    expect(second.classOwnerTeacherGrants.needed).toBe(0)
    expect(second.invalidRoleUsers.found).toBe(0)
    expect(second.schemaRepairs).toEqual({
      aiAnalysisPlagiarismType: 0,
      aiAnalysisOverallScoreScale: 0,
      vocabularyMissingStudentDeleted: 0,
      wordUsageEvidenceMissingRevisionDeleted: 0,
    })
    expect(await UserRole.countDocuments({ user: adminOwnerId })).toBe(2) // admin:primary + teacher:grant
  })
})
