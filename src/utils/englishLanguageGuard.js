import ErrorResponse from './ErrorResponse.js'

const STRIP_HTML_RE = /<[^>]*>/g
const UNICODE_WORD_RE = /\p{L}+(?:['’-]\p{L}+)*/gu
const ASCII_ENGLISH_WORD_RE = /^[a-zA-Z]+(?:['’-][a-zA-Z]+)*$/
const NON_ASCII_LETTER_RE = /[^\p{ASCII}]/gu
const UNICODE_LETTER_RE = /\p{L}/gu

/**
 * Heuristic check to verify an essay is written in English before spending AI quota.
 * Allows small amounts of proper nouns or loanwords (e.g., "Hà Nội", "phở"),
 * while rejecting essays written predominantly in Vietnamese or other non-English scripts.
 */
export function isLikelyEnglishEssay(content) {
  const plain = String(content || '').replace(STRIP_HTML_RE, ' ').trim()
  if (!plain) return false

  const words = plain.match(UNICODE_WORD_RE) || []
  if (words.length === 0) return false

  const letters = plain.match(UNICODE_LETTER_RE) || []
  if (letters.length === 0) return false

  const nonAsciiLetters = plain.match(NON_ASCII_LETTER_RE) || []
  const nonAsciiLetterRatio = nonAsciiLetters.length / letters.length

  const asciiWords = words.filter((w) => ASCII_ENGLISH_WORD_RE.test(w)).length
  const asciiWordRatio = asciiWords / words.length

  // Reject if >10% of letters are non-ASCII (e.g., Vietnamese diacritics, CJK, Cyrillic)
  // or if fewer than 65% of letter-tokens are ASCII English words.
  if (nonAsciiLetterRatio > 0.1 || asciiWordRatio < 0.65) {
    return false
  }

  return true
}

export function assertEnglishEssay(content) {
  if (!isLikelyEnglishEssay(content)) {
    throw new ErrorResponse(
      'Essay must be written in English to be graded by AI.',
      400,
      'ESSAY_NOT_ENGLISH',
    )
  }
}
