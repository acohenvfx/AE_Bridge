// Which video tracks must be OFF for a single-track grab to be isolated.
//
// CreateSubClip with enabled_tracks_only exports the enabled COMPOSITE, so any
// other enabled picture track carrying picture inside the grabbed span is
// flattened into the plate. use_clip_bounds spans the whole clip (not just the
// playhead frame) and handles extend it further, so the span checked is the
// target clip's record span plus handles on both sides.
//
// A track only conflicts if one of its clips OVERLAPS that span. Its clips are
// known from an EDL scan (`spans`: track number -> [[inFrame, outFrame), ...],
// absolute record frames). A track with no known spans, or a call with no
// `window`, falls back to the strict rule: any clips anywhere in the sequence
// conflict. Never guess "empty" for a track that wasn't scanned.
//
// The grab's guard and the auto-grab watchers must agree on this rule, or
// auto-grab retries a grab that can never pass on every poll.
//
// Pure (no MCAPI) so it can be unit-tested.

export const TRACKTYPE_PICTURE = 0

const isPicture = (t) => t && t.type === TRACKTYPE_PICTURE

// Enabled picture tracks, other than `trackNumber`, that have clips inside
// `window` ([inFrame, outFrame), handles included) — or, for a track whose
// clips are unknown, any clips at all.
export function isolationConflicts(tracks, trackNumber, { spans = null, window = null } = {}) {
  return (tracks || [])
    .filter((t) => isPicture(t) && t.number !== trackNumber && t.enabled && t.numSegments > 0)
    .filter((t) => {
      const known = window && spans ? spans[t.number] : null
      if (!Array.isArray(known)) return true
      return known.some(([a, b]) => a < window[1] && b > window[0])
    })
    .map((t) => t.number)
    .sort((a, b) => a - b)
}

// Track numbers that `isolationConflicts` would have to treat strictly
// because their clips are unknown.
export function unscannedTracks(tracks, trackNumber, spans) {
  return (tracks || [])
    .filter((t) => isPicture(t) && t.number !== trackNumber && t.enabled && t.numSegments > 0)
    .filter((t) => !spans || !Array.isArray(spans[t.number]))
    .map((t) => t.number)
}

// Build `spans` from parsed per-track EDL clips ({ [track]: [{rec_in, rec_out}] }).
// `toFrames` converts a record timecode to absolute frames.
export function spansFromEdls(edlsByTrack, toFrames) {
  const out = {}
  for (const [n, clips] of Object.entries(edlsByTrack || {})) {
    out[n] = (clips || [])
      .map((c) => [toFrames(c.rec_in), toFrames(c.rec_out)])
      .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
  }
  return out
}

// The record span a grab of the clip [recIn, recOut) can pull picture from.
export function grabWindow(recIn, recOut, handles, toFrames) {
  const h = Math.max(0, Number(handles) || 0)
  const a = toFrames(recIn)
  const b = toFrames(recOut)
  if (!Number.isFinite(a) || !Number.isFinite(b) || !(b > a)) return null
  return [a - h, b + h]
}

// Tracks Grab All must manage (solo, then restore): every stack track plus
// every picture track that has clips — the ones the guard would object to.
export function soloScope(tracks, stackTracks) {
  const out = new Set(stackTracks || [])
  for (const t of tracks || []) {
    if (isPicture(t) && t.numSegments > 0) out.add(t.number)
  }
  return [...out].sort((a, b) => a - b)
}

// Status text when `solo` is otherwise ready but other tracks still conflict.
export function conflictMessage(solo, conflicts) {
  const list = conflicts.map((n) => 'V' + n).join(', ')
  return 'Waiting — V' + solo + ' is soloed, but ' + list +
    (conflicts.length === 1 ? ' is' : ' are') +
    ' also enabled and ' + (conflicts.length === 1 ? 'has' : 'have') +
    ' clips over this shot; disable ' + (conflicts.length === 1 ? 'it' : 'them') +
    ' too so Avid doesn\'t flatten ' + (conflicts.length === 1 ? 'it' : 'them') + ' into the plate.'
}
