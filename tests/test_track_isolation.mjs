import assert from 'node:assert/strict'

import {
  isolationConflicts,
  unscannedTracks,
  spansFromEdls,
  grabWindow,
  soloScope,
  conflictMessage,
} from '../src/utils/api/trackIsolation.mjs'

const v = (number, enabled, numSegments = 1) => ({ number, type: 0, enabled, numSegments })
const audio = (number) => ({ number, type: 1, enabled: true, numSegments: 5 })

// Without scan data the rule is strict: V3 has clips somewhere, so it
// conflicts even though nothing says it is over this shot.
const tracks = [v(1, true), v(2, false), v(3, true), v(4, true, 0), audio(1)]
assert.deepEqual(isolationConflicts(tracks, 1), [3])
assert.deepEqual(isolationConflicts(tracks, 3), [1])
// Empty tracks and audio never conflict.
assert.deepEqual(isolationConflicts([v(1, true), v(4, true, 0), audio(2)], 1), [])
assert.deepEqual(isolationConflicts(null, 1), [])

// Grab All manages the stack AND every picture track with clips.
assert.deepEqual(soloScope(tracks, [1, 2]), [1, 2, 3])
// A stack track is kept even if MCAPI reports it empty.
assert.deepEqual(soloScope([v(1, true, 0)], [1]), [1])
assert.deepEqual(soloScope(null, [2, 1]), [1, 2])

// --- overlap rule ---------------------------------------------------------
// The reported case: V1 soloed for grabbing, V2-V7 enabled with clips
// elsewhere in the sequence but nothing over the V1 shot [1000, 1100).
{
  const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => v(n, true))
  const spans = { 2: [[0, 900]], 3: [[1200, 1300]], 4: [], 5: [[500, 1000]], 6: [[1100, 1500]], 7: [[2000, 2400]] }
  const window = [1000, 1100]
  assert.deepEqual(isolationConflicts(seven, 1, { spans, window }), [])
  // A clip overlapping the shot (even by one frame) still conflicts.
  assert.deepEqual(isolationConflicts(seven, 1, { spans: { ...spans, 3: [[1099, 1300]] }, window }), [3])
  // Handles widen the window: V6 starts right after the shot, so 5 frames of
  // tail handle reach into it.
  assert.deepEqual(isolationConflicts(seven, 1, { spans, window: [995, 1105] }), [5, 6])
  // An unscanned track is strict.
  const { 7: _drop, ...noV7 } = spans
  assert.deepEqual(isolationConflicts(seven, 1, { spans: noV7, window }), [7])
  assert.deepEqual(unscannedTracks(seven, 1, noV7), [7])
  // No window (e.g. unknown target span) -> strict for everything.
  assert.deepEqual(isolationConflicts(seven, 1, { spans }), [2, 3, 4, 5, 6, 7])
  // Disabled tracks never conflict, whatever their spans.
  assert.deepEqual(isolationConflicts([v(1, true), v(2, false)], 1, { spans: { 2: [[0, 5000]] }, window }), [])
}

{
  const toFrames = (tc) => Number(tc)
  assert.deepEqual(
    spansFromEdls({ 2: [{ rec_in: '10', rec_out: '20' }, { rec_in: '30', rec_out: '30' }], 3: [] }, toFrames),
    { 2: [[10, 20]], 3: [] }
  )
  assert.deepEqual(grabWindow('100', '200', 12, toFrames), [88, 212])
  assert.deepEqual(grabWindow('100', '200', undefined, toFrames), [100, 200])
  assert.equal(grabWindow('200', '100', 0, toFrames), null)
}

assert.match(conflictMessage(1, [3]), /V3 is also enabled and has clips over this shot/)
assert.match(conflictMessage(1, [3, 5]), /V3, V5 are also enabled and have clips/)

console.log('TRACK ISOLATION TESTS PASSED')
