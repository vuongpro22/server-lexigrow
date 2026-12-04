import mongoose from 'mongoose'

const STANDALONE_TX_PATTERN =
  /Transaction numbers are only allowed|Transaction is not supported|does not support retryable writes|replica set/i

/**
 * True when an error comes from attempting a multi-document transaction on a
 * standalone MongoDB server (where transactions / retryable writes are unavailable).
 *
 * Matches on the specific transaction/replica-set message rather than raw
 * `code === 20` / `IllegalOperation` alone so unrelated IllegalOperation errors
 * inside a transaction callback are never misclassified as standalone fallback.
 */
export function isStandaloneTransactionError(err) {
  if (!err || typeof err.message !== 'string') return false
  return STANDALONE_TX_PATTERN.test(err.message)
}

/**
 * True when Mongoose is connected to a real standalone `mongod` (not a replica
 * set / mongos) and neither `startSession` nor `connection.transaction` is mocked.
 * Allows callers to skip a doomed transaction round-trip on standalone servers
 * while keeping transactions active on replica sets (including 1-node RSPrimary)
 * and unit tests that spy on `mongoose.startSession`.
 */
export function isKnownStandaloneTopology() {
  if (
    typeof mongoose.startSession?.mock === 'object' ||
    typeof mongoose.connection?.transaction?.mock === 'object'
  ) {
    return false
  }
  const servers = mongoose.connection?.client?.topology?.description?.servers
  if (!servers || typeof servers.values !== 'function') return false
  const types = [...servers.values()].map(server => server?.type).filter(Boolean)
  return types.length > 0 && types.every(type => type === 'Standalone')
}
