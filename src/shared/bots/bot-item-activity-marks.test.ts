import { expect, it } from 'vitest'
import { mergeBotItemActivityMarks } from './bot-item-activity-marks'

it('keeps a read forward-only unless the bot cursor covers it and the write drops it', () => {
  const stored = { a: { seen: 200 }, b: { seen: 50 } }
  const next = mergeBotItemActivityMarks(
    stored,
    // a: a stale device's clear without the read; b: a device pruning a read the cursor covers.
    { a: { cleared: 300 }, b: { cleared: 60 } },
    100
  )
  expect(next).toEqual({ a: { cleared: 300, seen: 200 }, b: { cleared: 60 } })
  expect(mergeBotItemActivityMarks(next, { a: { seen: 150 } }, 100).a).toEqual({
    seen: 200,
    cleared: 300
  })
  expect(mergeBotItemActivityMarks(next, { a: null }, 100).a).toBeUndefined()
})

it("keeps another device's concurrent clear and newer unread under a stale device's whole-mark write", () => {
  // a: device A cleared at 300; b: device A re-marked event 400 unread. Device B then reads from its older snapshot.
  const stored = { a: { seen: 200, cleared: 300 }, b: { seen: 300, unread: 400 } }
  const next = mergeBotItemActivityMarks(stored, { a: { seen: 250 }, b: { seen: 350 } })
  expect(next).toEqual({ a: { seen: 250, cleared: 300 }, b: { seen: 350, unread: 400 } })
  // A write that saw the unread's event (a read through it) or cleared past it still drops it.
  expect(mergeBotItemActivityMarks(next, { b: { seen: 400 } }).b).toEqual({ seen: 400 })
  expect(mergeBotItemActivityMarks(next, { b: { cleared: 400 } }).b).toEqual({
    seen: 350,
    cleared: 400
  })
  // An unread made without seeing a later clear stays hidden behind it.
  expect(mergeBotItemActivityMarks(next, { a: { unread: 280 } }).a).toEqual({
    seen: 250,
    cleared: 300
  })
})
