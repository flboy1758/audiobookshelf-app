/**
 * Read along for EPUBs with media overlays (SMIL), which hold the time each piece of text is spoken.
 *
 * @typedef {{ audioHref: string, begin: number, end: number, sectionIndex: number, fragment: string }} OverlayClip - in the time of the audio file it names
 * @typedef {{ begin: number, end: number, sectionIndex: number, fragment: string }} ReadAlongClip - in book time, which is the time the player uses
 */

// How far the length of an embedded audio file may differ from the audio it is matched with, in seconds
const LENGTH_TOLERANCE = 1

// How much audio without text there may be at the end of the book, in seconds
const CLOSING_TOLERANCE = 10

// The names Storyteller v2 gives to pieces of audio: `<file number>-<chapter number>`
const PIECE_NAME = /^(\d{5})-(\d{5})$/
// Audio without text for longer than this is treated as an unsynced part of the book, not a pause. In seconds
const UNSYNCED_GAP = 30

const CLOCK_UNITS = { h: 3600, min: 60, s: 1, ms: 0.001 }

/**
 * Parse a SMIL clock value: `1:02:03.5`, `02:03.5`, `12.5s`, `12.5`
 *
 * @param {string} value
 * @returns {number|null}
 */
export function parseClock(value) {
  const text = (value || '').trim()
  if (/^\d+(:\d+){1,2}(\.\d+)?$/.test(text)) return text.split(':').reduce((total, part) => total * 60 + Number(part), 0)
  const match = text.match(/^(\d+(?:\.\d+)?|\.\d+)(h|min|ms|s)?$/)
  return match ? Number(match[1]) * CLOCK_UNITS[match[2] || 's'] : null
}

/**
 * Resolve a link inside the EPUB so that links from different files can be compared
 *
 * @param {string} href
 * @param {string} [relativeTo]
 * @returns {string}
 */
function resolveHref(href, relativeTo = '') {
  const root = 'https://invalid.invalid/'
  const url = new URL(href, root + relativeTo)
  url.search = ''
  return decodeURI(url.href.replace(root, ''))
}

/**
 * @param {Document} doc
 * @param {string} overlayHref
 * @param {Map<string, number>} sectionIndexByHref
 * @returns {OverlayClip[]}
 */
export function parseOverlayDocument(doc, overlayHref, sectionIndexByHref) {
  const clips = []
  for (const par of Array.from(doc.getElementsByTagNameNS('*', 'par'))) {
    const text = par.getElementsByTagNameNS('*', 'text')[0]
    const audio = par.getElementsByTagNameNS('*', 'audio')[0]
    if (!text?.getAttribute('src') || !audio?.getAttribute('src')) continue

    const begin = parseClock(audio.getAttribute('clipBegin')) || 0
    const end = parseClock(audio.getAttribute('clipEnd'))
    const [textHref, fragment] = resolveHref(text.getAttribute('src'), overlayHref).split('#')
    const sectionIndex = sectionIndexByHref.get(textHref)
    if (end === null || end <= begin || !fragment || sectionIndex === undefined) continue

    clips.push({ audioHref: resolveHref(audio.getAttribute('src'), overlayHref), begin, end, sectionIndex, fragment })
  }
  return clips
}

/**
 * Read every media overlay in the book. Empty when it has none.
 *
 * @param {import('epubjs').Book} book
 * @returns {Promise<OverlayClip[]>}
 */
export async function loadOverlayClips(book) {
  const manifest = book.packaging.manifest
  const sections = book.spine.spineItems
  const overlayIds = new Set(sections.map((section) => manifest[section.idref]?.overlay).filter((id) => manifest[id]))
  const sectionIndexByHref = new Map(sections.filter((section) => section.href).map((section) => [resolveHref(section.href), section.index]))

  const clips = await Promise.all(
    [...overlayIds].map(async (id) => {
      const { href } = manifest[id]
      // epub.js returns SMIL files as text
      const smil = await book.load(href)
      return parseOverlayDocument(new DOMParser().parseFromString(smil, 'application/xml'), href, sectionIndexByHref)
    })
  )
  return [].concat(...clips)
}

function fileStem(path) {
  return path
    .split('/')
    .pop()
    .replace(/\.[^.]+$/, '')
}

function isSameLength(a, b) {
  return Math.abs(a - b) <= LENGTH_TOLERANCE
}

/**
 * Get the chapters of an audio file, in the time of that file.
 *
 * The server includes them on each track, but the native apps do not store them. The chapters of the book are the same unless
 * they were edited, which the length check in getAudioFileOffset finds.
 *
 * @param {Object} track
 * @param {{ start: number, end: number }[]} [bookChapters]
 * @returns {{ start: number, end: number }[]}
 */
function getTrackChapters(track, bookChapters) {
  if (track.chapters) return track.chapters
  const start = track.startOffset - LENGTH_TOLERANCE
  const end = track.startOffset + track.duration + LENGTH_TOLERANCE
  return (bookChapters || []).filter((chapter) => chapter.start >= start && chapter.end <= end).map((chapter) => ({ start: chapter.start - track.startOffset, end: chapter.end - track.startOffset }))
}

/**
 * Get where an audio file embedded in the EPUB starts in book time, or null if it can't be matched.
 * - Storyteller v3 embeds the original files under their own names.
 * - Storyteller v2 cuts each file at its embedded chapters and names the pieces `<file number>-<chapter number>`. It leaves out
 *   pieces that match no text, so the numbers must be used: adding up the lengths of the pieces before it gives a wrong time.
 *
 * @param {string} href
 * @param {number} lastClipEnd - in the time of the audio file
 * @param {Object[]} tracks
 * @param {{ start: number, end: number }[]} [bookChapters]
 * @returns {number|null}
 */
function getAudioFileOffset(href, lastClipEnd, tracks, bookChapters) {
  const stem = fileStem(href)
  const sameName = tracks.filter((track) => fileStem(track.metadata?.filename || '') === stem)
  if (sameName.length === 1) return lastClipEnd <= sameName[0].duration + LENGTH_TOLERANCE ? sameName[0].startOffset : null

  const piece = stem.match(PIECE_NAME)
  const track = piece && tracks[Number(piece[1]) - 1]
  if (!track) return null

  const pieceIndex = Number(piece[2]) - 1
  const chapters = getTrackChapters(track, bookChapters)
  if (!chapters.length) return pieceIndex === 0 && isSameLength(lastClipEnd, track.duration) ? track.startOffset : null
  const chapter = chapters[pieceIndex]
  return chapter && isSameLength(lastClipEnd, chapter.end - chapter.start) ? track.startOffset + chapter.start : null
}

/**
 * Get where each embedded audio file starts in book time when the audio of the book was made from those files, e.g. an M4B made
 * from the EPUB. Their names and numbers are lost, but they are all there in the same order and each one starts a chapter.
 *
 * @param {Object<string, number>} lastClipEnds - by href, in the order they are read
 * @param {Object[]} tracks
 * @param {{ start: number, end: number }[]} [bookChapters]
 * @returns {Object<string, number>|null} null unless the files and chapters line up from start to end
 */
function getOffsetsInOrder(lastClipEnds, tracks, bookChapters) {
  const chapters = [].concat(
    ...tracks.map((track) => {
      const trackChapters = getTrackChapters(track, bookChapters)
      if (!trackChapters.length) return [{ start: track.startOffset, end: track.startOffset + track.duration }]
      return trackChapters.map(({ start, end }) => ({ start: track.startOffset + start, end: track.startOffset + end }))
    })
  )

  // The server plays numbered pieces in the order of their numbers, which is not always the order of the text
  const hrefs = Object.keys(lastClipEnds)
  if (hrefs.every((href) => PIECE_NAME.test(fileStem(href)))) hrefs.sort((a, b) => fileStem(a).localeCompare(fileStem(b)))

  const offsets = {}
  let index = 0
  for (const href of hrefs) {
    const lastClipEnd = lastClipEnds[href]
    if (!chapters[index]) return null
    const start = chapters[index].start
    // A file can have several chapters
    while (index < chapters.length && chapters[index].end - start < lastClipEnd - LENGTH_TOLERANCE) index++
    if (!chapters[index]) return null
    // Closing credits after the last text do not move any of the text
    const isClosing = index === chapters.length - 1 && href !== hrefs[0]
    const unspoken = chapters[index].end - start - lastClipEnd
    if (Math.abs(unspoken) > LENGTH_TOLERANCE && !(isClosing && unspoken > 0 && unspoken <= CLOSING_TOLERANCE)) return null
    offsets[href] = start
    index++
  }
  return index === chapters.length ? offsets : null
}

export class ReadAlongTimeline {
  /** @param {ReadAlongClip[]} clips */
  constructor(clips) {
    // In the order they are spoken
    this.clips = [...clips].sort((a, b) => a.begin - b.begin)
    this.clipsBySection = new Map()
    for (const clip of this.clips) {
      if (!this.clipsBySection.has(clip.sectionIndex)) this.clipsBySection.set(clip.sectionIndex, [])
      this.clipsBySection.get(clip.sectionIndex).push(clip)
    }
  }

  /** @returns {ReadAlongClip[]} */
  getSectionClips(sectionIndex) {
    return this.clipsBySection.get(sectionIndex) || []
  }

  /**
   * Get the index of the last clip that starts at or before this time, or -1
   *
   * @param {number} time
   * @returns {number}
   */
  lastStartedIndex(time) {
    let low = 0
    let high = this.clips.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.clips[middle].begin <= time) low = middle + 1
      else high = middle
    }
    return low - 1
  }

  /** @returns {ReadAlongClip|null} */
  findClip(time) {
    const clip = this.clips[this.lastStartedIndex(time)]
    return clip && time < clip.end ? clip : null
  }

  /**
   * Get the first section being read aloud without sync data at this time, e.g. a chapter Storyteller could not align
   *
   * @param {number} time
   * @returns {number|null}
   */
  findUnsyncedSection(time) {
    const index = this.lastStartedIndex(time)
    const previous = this.clips[index]
    const next = this.clips[index + 1]
    if (!previous || !next || time < previous.end || next.begin - previous.end < UNSYNCED_GAP) return null
    return next.sectionIndex - previous.sectionIndex > 1 ? previous.sectionIndex + 1 : null
  }

  /**
   * Get the time the audio reaches a section that has no clips of its own
   *
   * @param {number} sectionIndex
   * @returns {number|null}
   */
  getUnsyncedSectionTime(sectionIndex) {
    const next = this.clips.find((clip) => clip.sectionIndex > sectionIndex)
    const previous = this.clips.filter((clip) => clip.sectionIndex < sectionIndex).pop()
    if (previous && next && next.begin - previous.end >= UNSYNCED_GAP) return previous.end
    return next ? next.begin : null
  }
}

/**
 * Convert the clips to book time. Returns null unless every embedded audio file matches the audio in Audiobookshelf,
 * because highlighting the wrong text is worse than no highlighting.
 *
 * @param {OverlayClip[]} clips
 * @param {{ tracks?: Object[], chapters?: { start: number, end: number }[] }} media
 * @returns {ReadAlongTimeline|null}
 */
export function buildReadAlongTimeline(clips, media) {
  const tracks = media?.tracks || []
  if (!clips.length || !tracks.length) return null

  const lastClipEnds = {}
  for (const clip of clips) lastClipEnds[clip.audioHref] = Math.max(lastClipEnds[clip.audioHref] || 0, clip.end)

  let offsets = {}
  for (const href in lastClipEnds) {
    offsets[href] = getAudioFileOffset(href, lastClipEnds[href], tracks, media.chapters)
    if (offsets[href] === null) {
      offsets = getOffsetsInOrder(lastClipEnds, tracks, media.chapters)
      if (!offsets) {
        console.warn(`[ReadAlong] No matching audio for ${href} (${lastClipEnds[href]}s)`)
        return null
      }
      break
    }
  }

  return new ReadAlongTimeline(clips.map(({ audioHref, begin, end, sectionIndex, fragment }) => ({ begin: offsets[audioHref] + begin, end: offsets[audioHref] + end, sectionIndex, fragment })))
}
