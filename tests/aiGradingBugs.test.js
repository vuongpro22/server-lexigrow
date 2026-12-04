import { describe, expect, it, vi } from 'vitest'
import { isLikelyEnglishEssay, assertEnglishEssay } from '../src/utils/englishLanguageGuard.js'
import { calculateCefrDistribution } from '../src/services/ai.service.js'
import { sanitizeEssayTitle } from '../src/controllers/essay.controller.js'
import { translateText } from '../src/controllers/analysis.controller.js'

describe('B1 — English language guard before AI grading', () => {
  it('rejects a Vietnamese-only essay with 400 ESSAY_NOT_ENGLISH', () => {
    const vietnameseEssay =
      'Hôm nay trời rất đẹp và tôi đi học cùng các bạn ở trường đại học. ' +
      'Chúng tôi học nhiều môn học thú vị về công nghệ thông tin và trí tuệ nhân tạo. ' +
      'Buổi chiều chúng tôi thường ngồi uống cà phê và thảo luận về dự án tốt nghiệp của nhóm.'

    expect(isLikelyEnglishEssay(vietnameseEssay)).toBe(false)
    expect(() => assertEnglishEssay(vietnameseEssay)).toThrowError(/English/i)
    try {
      assertEnglishEssay(vietnameseEssay)
    } catch (err) {
      expect(err.statusCode).toBe(400)
      expect(err.code).toBe('ESSAY_NOT_ENGLISH')
    }
  })

  it('allows an English essay that includes Vietnamese proper nouns', () => {
    const englishWithNames =
      'Last summer my friend Nguyễn Văn Minh visited Hà Nội and tried traditional phở near Hoan Kiem Lake. ' +
      'Although the weather was quite humid, he enjoyed exploring historical landmarks, practicing English ' +
      'with international travelers, and writing detailed journal entries about Vietnamese culture every evening.'

    expect(isLikelyEnglishEssay(englishWithNames)).toBe(true)
    expect(() => assertEnglishEssay(englishWithNames)).not.toThrow()
  })

  it('rejects empty or markup-only content', () => {
    expect(isLikelyEnglishEssay('')).toBe(false)
    expect(isLikelyEnglishEssay('<p>   </p>')).toBe(false)
  })
})

describe('B2 — CEFR distribution advancedPercentage accuracy', () => {
  it('does not count A1 words with non-empty AWL string as advanced', async () => {
    const dist = await calculateCefrDistribution(
      'My brother went to school early this morning.',
      [{ word: 'school', cefr: 'A1', awl: 'Sublist 2' }],
    )

    expect(dist.matchedWords).toBe(1)
    expect(dist.a1).toBe(100)
    expect(dist.b2).toBe(0)
    expect(dist.advancedPercentage).toBe(0)
  })

  it('counts B2/C1/C2 words as advanced', async () => {
    const dist = await calculateCefrDistribution(
      'Modern innovation transforms digital education.',
      [
        { word: 'school', cefr: 'A1', awl: 'Sublist 2' },
        { word: 'innovation', cefr: 'B2', awl: 'Sublist 7' },
        { word: 'transforms', cefr: 'C1', awl: '' },
      ],
    )

    expect(dist.matchedWords).toBe(2)
    expect(dist.b2).toBe(50)
    expect(dist.c1).toBe(50)
    expect(dist.advancedPercentage).toBe(100)
  })
})

describe('F1 — translateText input length validation', () => {
  it('rejects text exceeding 1000 characters with 400 Bad Request', async () => {
    const req = { body: { text: 'a'.repeat(1001) } }
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }
    const next = vi.fn()

    await translateText(req, res, next)

    expect(next).toHaveBeenCalledTimes(1)
    const err = next.mock.calls[0][0]
    expect(err.statusCode).toBe(400)
    expect(err.message).toMatch(/1000/)
  })

  it('rejects whitespace-only text with 400 Bad Request', async () => {
    const req = { body: { text: '   ' } }
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }
    const next = vi.fn()

    await translateText(req, res, next)

    expect(next).toHaveBeenCalledTimes(1)
    expect(next.mock.calls[0][0].statusCode).toBe(400)
  })
})

describe('F2 — sanitizeEssayTitle strips script and HTML tags', () => {
  it('removes script tags and their payload while preserving plain title text', () => {
    const raw = `<script>alert('xss')</script> <b>My Clean Essay</b>`
    expect(sanitizeEssayTitle(raw)).toBe('My Clean Essay')
  })
})
