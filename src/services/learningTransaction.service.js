import mongoose from 'mongoose'
import LearningOperation from '../models/LearningOperation.js'
import { hash, fail } from '../utils/learning.js'
import { isKnownStandaloneTopology, isStandaloneTransactionError } from '../utils/mongoTransaction.js'

export async function runLearningTransaction(work) {
  if (isKnownStandaloneTopology()) return work(null)
  try {
    return await mongoose.connection.transaction(work)
  } catch (err) {
    if (!isStandaloneTransactionError(err)) throw err
    return work(null)
  }
}
function replay(receipt, fingerprint) {
  if (receipt.fingerprint !== fingerprint) fail('Idempotency key reused with different data', 409)
  if (receipt.result === undefined || receipt.result === null)
    fail('Previous submission did not finish. Reload the session before submitting again.', 409)
  return { result: receipt.result, replayed: true }
}
// The operation receipt and all domain writes commit together. MongoDB replica set required.
export async function transactIntent(student, scope, key, payload, work, { beforeCreate } = {}) {
  const fingerprint = hash(payload),
    query = { student, scope, key }
  const previous = await LearningOperation.findOne(query).lean()
  if (previous) {
    return replay(previous, fingerprint)
  }
  if (beforeCreate) await beforeCreate()

  const runSequential = async () => {
    const committed = await LearningOperation.findOne(query).lean()
    if (committed) {
      return replay(committed, fingerprint)
    }

    const [op] = await LearningOperation.create([{ ...query, fingerprint }])
    const data = await work(null) // work() receives null tx, must handle it
    op.result = JSON.parse(JSON.stringify(data))
    await op.save()
    return { result: op.result, replayed: false }
  }

  if (isKnownStandaloneTopology()) {
    try {
      return await runSequential()
    } catch (err) {
      if (err.code === 11000) {
        const committed = await LearningOperation.findOne(query).lean()
        if (!committed) throw err
        return replay(committed, fingerprint)
      }
      throw err
    }
  }

  // Try transaction first; fallback to sequential if MongoDB doesn't support it.
  try {
    const result = await mongoose.connection.transaction(async (tx) => {
      const receipt = await LearningOperation.findOne(query).session(tx)
      if (receipt) {
        return replay(receipt, fingerprint)
      }
      const [op] = await LearningOperation.create([{ ...query, fingerprint }], {
        session: tx,
      })
      const data = await work(tx)
      op.result = JSON.parse(JSON.stringify(data))
      await op.save({ session: tx })
      return { result: op.result, replayed: false }
    })
    return result
  } catch (err) {
    // Fallback for standalone MongoDB: run sequentially (no atomicity but works for dev)
    if (isStandaloneTransactionError(err)) {
      console.warn(
        `⚠️ [transactIntent] MongoDB transaction not supported (standalone mode). ` +
        `Falling back to sequential execution for ${scope}:${key}. ` +
        `For production, use a replica set.`
      )
      return runSequential()
    }

    // Duplicate key: another process already created it
    if (err.code === 11000) {
      const committed = await LearningOperation.findOne(query).lean()
      if (!committed) throw err
      return replay(committed, fingerprint)
    }

    throw err
  }
}
