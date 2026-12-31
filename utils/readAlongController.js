export const READ_ALONG_ACTIVE_CLASS = 'abs-read-along-active'
// Added when the highlighted element is a block, like a paragraph, which is filled as a whole instead of line by line
export const READ_ALONG_BLOCK_CLASS = 'abs-read-along-block'

const MAX_NAVIGATION_ATTEMPTS = 5
// A page change this soon after a touch counts as made by the user. Pages are not turned automatically during this time
const USER_INPUT_MS = 1000
// How long to wait for the player to reach a new position. Until then it can still report the old one
const SEEK_TIMEOUT_MS = 5000

/**
 * The longest a sentence stays highlighted, in seconds. The last sentence of an audio file can be timed to the end of
 * the file, including minutes of credits. This allows for very slow speech.
 *
 * @param {string} text
 * @returns {number}
 */
function maxHighlightSeconds(text) {
  return Math.max(15, text.length / 5)
}

/**
 * Highlights the text being spoken and keeps it on screen. It only follows the time it is given and never controls the audio.
 * When the user moves elsewhere in the book, it stops turning pages until the spoken text is on screen again or follow() is called.
 *
 * epub.js replaces its pages when they are resized or scrolled away, so nothing about them is kept between updates.
 */
export class ReadAlongController {
  /**
   * @param {import('epubjs').Rendition} rendition
   * @param {import('./readAlongTimeline').ReadAlongTimeline} timeline
   * @param {(isFollowing: boolean) => void} onFollowingChange
   */
  constructor(rendition, timeline, onFollowingChange) {
    this.rendition = rendition
    this.timeline = timeline
    this.onFollowingChange = onFollowingChange
    this.time = null
    this.pendingSeek = null
    this.isFollowing = true
    this.isNavigating = false
    this.isTouching = false
    this.lastInputTime = 0
    this.navigationTarget = null
    this.navigationAttempts = 0

    this.onRelocated = this.onRelocated.bind(this)
    this.onTouchStart = this.onTouchStart.bind(this)
    this.onTouchEnd = this.onTouchEnd.bind(this)
    rendition.on('relocated', this.onRelocated)
    rendition.on('touchstart', this.onTouchStart)
    rendition.on('touchend', this.onTouchEnd)
  }

  /**
   * Call this at least a few times per second while the book is in the player
   *
   * @param {number|null} time - the player's position in book time, or null when this book is not in the player
   */
  update(time) {
    time = this.resolveSeek(time)
    this.time = time
    const clip = time === null ? null : this.timeline.findClip(time)
    const element = clip && this.getElement(clip)
    const isHighlighted = element && time - clip.begin <= maxHighlightSeconds(element.textContent)
    this.setHighlight(isHighlighted ? element : null)

    if (time === null || this.isNavigating) return
    if (element && this.isOnScreen(element)) {
      this.navigationTarget = null
      this.setFollowing(true)
      return
    }
    if (!this.isFollowing || this.isUserInput()) return

    if (clip) {
      this.navigate(clip.sectionIndex, clip.fragment)
    } else {
      const section = this.timeline.findUnsyncedSection(time)
      if (section !== null && section !== this.rendition.location?.start.index) this.navigate(section)
    }
  }

  /**
   * Follow the text being spoken from the next update on
   */
  resumeFollowing() {
    this.navigationTarget = null
    this.lastInputTime = 0
    this.setFollowing(true)
  }

  /**
   * Follow the text at the position the player is about to move to. Call this before seeking.
   *
   * @param {number} time - in book time
   */
  followSeek(time) {
    // Keep the first position when seeking again before the player got there
    const from = this.pendingSeek ? this.pendingSeek.from : this.time
    this.pendingSeek = { from, to: time, expiresAt: Date.now() + SEEK_TIMEOUT_MS }
    this.resumeFollowing()
  }

  /**
   * Get the time to use for a time reported by the player. During a seek this is the target, until the player gets there
   *
   * @param {number|null} time
   * @returns {number|null}
   */
  resolveSeek(time) {
    if (!this.pendingSeek) return time
    const { from, to, expiresAt } = this.pendingSeek
    const hasArrived = time === null || from === null || Math.abs(time - to) <= Math.abs(time - from)
    if (!hasArrived && Date.now() < expiresAt) return to
    this.pendingSeek = null
    return time
  }

  /**
   * Go to the text being spoken and keep following it
   */
  follow() {
    this.resumeFollowing()
    this.update(this.time)
  }

  /**
   * Call this when the user turns the page or picks a chapter with a control outside the page
   */
  userNavigated() {
    this.lastInputTime = Date.now()
  }

  /**
   * Get the time the first sentence on the current page is spoken
   *
   * @returns {number|null}
   */
  getPageTime() {
    const start = this.rendition.location?.start
    if (!start) return null

    let partlyVisible = null
    const contents = this.rendition.getContents().sort((a, b) => a.sectionIndex - b.sectionIndex)
    for (const { document, sectionIndex } of contents) {
      for (const clip of this.timeline.getSectionClips(sectionIndex)) {
        const element = document.getElementById(clip.fragment)
        if (!element) continue
        // Prefer a sentence that starts on this page over one that continues from the previous page
        if (this.isOnScreen(element, true)) return clip.begin
        if (!partlyVisible && this.isOnScreen(element)) partlyVisible = clip
      }
    }
    if (partlyVisible) return partlyVisible.begin
    const clips = this.timeline.getSectionClips(start.index)
    return clips.length ? clips[0].begin : this.timeline.getUnsyncedSectionTime(start.index)
  }

  /**
   * Get the time the sentence that contains this element is spoken
   *
   * @param {Element} target
   * @returns {number|null}
   */
  getSentenceTime(target) {
    const contents = this.rendition.getContents().find((c) => c.document === target?.ownerDocument)
    if (!contents || target.closest?.('a[href]')) return null
    const clips = this.timeline.getSectionClips(contents.sectionIndex)
    for (let element = target; element; element = element.parentElement) {
      const clip = element.id && clips.find((c) => c.fragment === element.id)
      if (clip) return clip.begin
    }
    return null
  }

  destroy() {
    this.setHighlight(null)
    this.rendition.off('relocated', this.onRelocated)
    this.rendition.off('touchstart', this.onTouchStart)
    this.rendition.off('touchend', this.onTouchEnd)
  }

  onTouchStart() {
    this.isTouching = true
  }

  onTouchEnd() {
    this.isTouching = false
    this.lastInputTime = Date.now()
  }

  onRelocated() {
    if (this.time === null || this.isNavigating || !this.isUserInput()) return
    const clip = this.timeline.findClip(this.time)
    const element = clip && this.getElement(clip)
    if (!element || !this.isOnScreen(element)) this.setFollowing(false)
  }

  isUserInput() {
    return this.isTouching || Date.now() - this.lastInputTime < USER_INPUT_MS
  }

  getElement(clip) {
    const contents = this.rendition.getContents().find((c) => c.sectionIndex === clip.sectionIndex)
    return contents?.document?.getElementById(clip.fragment) || null
  }

  /**
   * @param {Element} element
   * @param {boolean} [startOnly] - only check where the text starts
   * @returns {boolean}
   */
  isOnScreen(element, startOnly = false) {
    const container = this.rendition.manager?.container
    const frame = element.ownerDocument.defaultView?.frameElement
    if (!container || !frame) return false

    const screen = container.getBoundingClientRect()
    const frameLeft = frame.getBoundingClientRect().left
    // WebKit returns wrong bounds for elements in columns, but not for ranges
    const range = element.ownerDocument.createRange()
    range.selectNodeContents(element)
    const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0)
    return (startOnly ? rects.slice(0, 1) : rects).some((rect) => {
      const center = frameLeft + (rect.left + rect.right) / 2
      return center > screen.left && center < screen.right
    })
  }

  setFollowing(isFollowing) {
    if (this.isFollowing === isFollowing) return
    this.isFollowing = isFollowing
    this.onFollowingChange(isFollowing)
  }

  setHighlight(element) {
    for (const { document } of this.rendition.getContents()) {
      for (const highlighted of Array.from(document.getElementsByClassName(READ_ALONG_ACTIVE_CLASS))) {
        if (highlighted !== element) highlighted.classList.remove(READ_ALONG_ACTIVE_CLASS, READ_ALONG_BLOCK_CLASS)
      }
    }
    if (!element || element.classList.contains(READ_ALONG_ACTIVE_CLASS)) return
    const isBlock = element.ownerDocument.defaultView?.getComputedStyle(element).display !== 'inline'
    element.classList.add(READ_ALONG_ACTIVE_CLASS)
    element.classList.toggle(READ_ALONG_BLOCK_CLASS, isBlock)
  }

  async navigate(sectionIndex, fragment = '') {
    const section = this.rendition.book.spine.get(sectionIndex)
    if (!section) return
    const target = fragment ? `${section.href}#${fragment}` : section.href

    if (this.navigationTarget !== target) {
      this.navigationTarget = target
      this.navigationAttempts = 0
    }
    if (this.navigationAttempts >= MAX_NAVIGATION_ATTEMPTS) return
    this.navigationAttempts++

    this.isNavigating = true
    try {
      await this.rendition.display(target)
    } catch (error) {
      console.error('[ReadAlong] Failed to go to the text being spoken', error)
    } finally {
      this.isNavigating = false
    }
  }
}
