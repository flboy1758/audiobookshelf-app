<template>
  <div id="epub-frame" class="w-full">
    <div id="viewer" class="h-full w-full"></div>

    <div class="fixed left-0 h-8 w-full px-4 flex items-center" :class="isLightTheme ? 'bg-white text-black' : isDarkTheme ? 'bg-[#232323] text-white/80' : 'bg-black text-white/80'" :style="{ bottom: isPlayerOpen ? '120px' : '0px' }">
      <p v-if="totalLocations" class="text-xs text-slate-600">Location {{ currentLocationNum }} of {{ totalLocations }}</p>
      <div class="flex-grow" />
      <p class="text-xs">{{ progress }}%</p>
    </div>

    <button v-if="canReturnToSpokenText" type="button" class="fixed left-0 right-0 mx-auto w-max max-w-[90vw] z-20 flex items-center rounded-full px-4 py-2 bg-primary text-fg border border-border shadow-lg" :style="{ bottom: isPlayerOpen ? '160px' : '40px' }" @touchstart.stop @touchend.stop @click.stop="returnToSpokenText">
      <span class="material-symbols text-xl mr-2">my_location</span>
      <span class="text-sm truncate">{{ $strings.ButtonReturnToSpokenText }}</span>
    </button>
  </div>
</template>

<script>
import ePub from 'epubjs'
import { AbsAudioPlayer } from '@/plugins/capacitor'
import { loadOverlayClips, buildReadAlongTimeline } from '@/utils/readAlongTimeline'
import { ReadAlongController } from '@/utils/readAlongController'
import { getReadAlongHighlightRules } from '@/utils/readAlongHighlight'

const READ_ALONG_UPDATE_MS = 200
// Seconds added when seeking to a sentence. Players can round the time down, which would land in the previous sentence
const SEEK_MARGIN = 0.01

export default {
  props: {
    url: String,
    libraryItem: {
      type: Object,
      default: () => {}
    },
    isLocal: Boolean,
    keepProgress: Boolean
  },
  data() {
    return {
      /** @type {ePub.Book} */
      book: null,
      /** @type {ePub.Rendition} */
      rendition: null,
      progress: 0,
      totalLocations: 0,
      currentLocationNum: 0,
      currentLocationCfi: null,
      inittingDisplay: true,
      isRefreshingUI: false,
      isReadAlongAvailable: false,
      isFollowingAudio: true,
      ereaderSettings: {
        theme: 'dark',
        font: 'serif',
        fontScale: 100,
        lineSpacing: 115,
        textStroke: 0,
        readAlongHighlight: true
      }
    }
  },
  watch: {
    isPlayerOpen() {
      this.refreshUI()
    }
  },
  computed: {
    /** @returns {string} */
    libraryItemId() {
      return this.libraryItem?.id
    },
    localLibraryItem() {
      if (this.isLocal) return this.libraryItem
      return this.libraryItem.localLibraryItem || null
    },
    localLibraryItemId() {
      return this.localLibraryItem?.id
    },
    serverLibraryItemId() {
      if (!this.isLocal) return this.libraryItem.id
      // Check if local library item is connected to the current server
      if (!this.libraryItem.serverAddress || !this.libraryItem.libraryItemId) return null
      if (this.$store.getters['user/getServerAddress'] === this.libraryItem.serverAddress) {
        return this.libraryItem.libraryItemId
      }
      return null
    },
    isPlayerOpen() {
      return this.$store.getters['getIsPlayerOpen']
    },
    /**
     * The audio of this book is open in the player, downloaded or from the server
     */
    isInPlayer() {
      const session = this.$store.state.currentPlaybackSession
      if (!session || session.episodeId || session.localEpisodeId) return false
      return (!!this.serverLibraryItemId && session.libraryItemId === this.serverLibraryItemId) || (!!this.localLibraryItemId && session.localLibraryItem?.id === this.localLibraryItemId)
    },
    /**
     * A double tap can move the audio. Reader.vue uses this to know if it should wait for a second tap
     */
    canJumpToSentence() {
      return this.isReadAlongAvailable && this.isInPlayer
    },
    canReturnToSpokenText() {
      return this.isReadAlongAvailable && this.isInPlayer && !this.isFollowingAudio
    },
    readerHeightOffset() {
      return this.isPlayerOpen ? 204 : 104
    },
    /** @returns {Array<ePub.NavItem>} */
    chapters() {
      return this.book?.navigation?.toc || []
    },
    userItemProgress() {
      if (this.isLocal) return this.localItemProgress
      return this.serverItemProgress
    },
    localItemProgress() {
      return this.$store.getters['globals/getLocalMediaProgressById'](this.localLibraryItemId)
    },
    serverItemProgress() {
      return this.$store.getters['user/getUserMediaProgress'](this.serverLibraryItemId)
    },
    localStorageLocationsKey() {
      return `ebookLocations-${this.libraryItemId}`
    },
    savedEbookLocation() {
      if (!this.keepProgress) return null
      if (!this.userItemProgress?.ebookLocation) return null
      // Validate ebookLocation is an epubcfi
      if (!String(this.userItemProgress.ebookLocation).startsWith('epubcfi')) return null
      return this.userItemProgress.ebookLocation
    },
    isLightTheme() {
      return this.ereaderSettings.theme === 'light'
    },
    isDarkTheme() {
      return this.ereaderSettings.theme === 'dark'
    },
    themeRules() {
      const isDark = this.ereaderSettings.theme === 'dark'
      const isBlack = this.ereaderSettings.theme === 'black'
      const fontColor = isDark ? '#fff' : isBlack ? '#fff' : '#000'
      const backgroundColor = isDark ? 'rgb(35 35 35)' : isBlack ? 'rgb(0 0 0)' : 'rgb(255, 255, 255)'

      return {
        '*': {
          color: `${fontColor}!important`,
          // A solid color here would cover the bottom of the letters on the line above
          'background-color': 'transparent!important',
          'line-height': this.ereaderSettings.lineSpacing + '%!important',
          '-webkit-text-stroke': this.ereaderSettings.textStroke / 100 + 'px ' + fontColor + '!important'
        },
        'html, body': {
          'background-color': `${backgroundColor}!important`
        },
        a: {
          color: `${fontColor}!important`
        },
        ...getReadAlongHighlightRules({
          isEnabled: this.ereaderSettings.readAlongHighlight,
          isDark: isDark || isBlack,
          lineSpacing: this.ereaderSettings.lineSpacing
        })
      }
    }
  },
  methods: {
    updateSettings(settings) {
      this.ereaderSettings = settings

      if (!this.rendition) return

      this.applyTheme()

      const fontScale = settings.fontScale || 100
      this.rendition.themes.fontSize(`${fontScale}%`)
      this.rendition.themes.font(settings.font)
      this.rendition.spread(settings.spread || 'auto')
    },
    goToChapter(href) {
      this.readAlong?.userNavigated()
      return this.rendition?.display(href)
    },
    prev() {
      if (this.rendition) {
        this.readAlong?.userNavigated()
        this.rendition.prev()
      }
    },
    next() {
      if (this.rendition) {
        this.readAlong?.userNavigated()
        this.rendition.next()
      }
    },
    /**
     * Highlight the text the audio player is speaking, for EPUBs with media overlays that match the audio of the book.
     * This only reads the time of the player, so opening or closing the reader never affects playback.
     */
    async initReadAlong() {
      try {
        const clips = await loadOverlayClips(this.book)
        if (!clips.length || this._isDestroyed) return

        const timeline = buildReadAlongTimeline(clips, this.libraryItem.media) || buildReadAlongTimeline(clips, await this.fetchServerMedia())
        if (this._isDestroyed) return
        if (!timeline) {
          if (this.libraryItem.media.tracks?.length) this.$toast.warning(this.$strings.ToastReadAlongAudioMismatch)
          return
        }

        // Not reactive because Vue would walk through every sentence of the book
        this.readAlong = new ReadAlongController(this.rendition, timeline, (isFollowing) => {
          this.isFollowingAudio = isFollowing
        })
        this.isReadAlongAvailable = true
        this.$emit('read-along-available')
        this.readAlongInterval = setInterval(this.updateReadAlong, READ_ALONG_UPDATE_MS)
      } catch (error) {
        // The book can still be read normally
        console.error('[EpubReader] Failed to load read along data', error)
      }
    },
    /**
     * Get the media of this book from the server. It includes the chapters of each audio file, which the native apps do not store
     *
     * @returns {Promise<Object|null>}
     */
    async fetchServerMedia() {
      if (!this.serverLibraryItemId) return null
      const libraryItem = await this.$nativeHttp.get(`/api/items/${this.serverLibraryItemId}?expanded=1`, { connectTimeout: 7000 }).catch((error) => {
        console.error('[EpubReader] Failed to get library item', error)
        return null
      })
      return libraryItem?.media || null
    },
    async updateReadAlong() {
      if (this.isUpdatingReadAlong || document.hidden) return
      this.isUpdatingReadAlong = true
      try {
        let time = null
        if (this.isInPlayer) {
          // The position is not known until the player has loaded
          if (this.$store.state.playerIsLoading) return
          time = (await AbsAudioPlayer.getCurrentTime()).value
        }
        if (!this._isDestroyed) this.readAlong.update(time)
      } catch (error) {
        console.error('[EpubReader] Failed to update read along', error)
      } finally {
        this.isUpdatingReadAlong = false
      }
    },
    returnToSpokenText() {
      this.readAlong?.follow()
    },
    /**
     * Move the audio to a sentence. It stays paused if it is paused.
     *
     * @param {Element} target - element in the page that was tapped
     */
    async jumpToSentence(target) {
      const time = this.canJumpToSentence ? this.readAlong.getSentenceTime(target) : null
      if (time === null || this.$store.state.playerIsLoading) return
      await this.$hapticsImpact()
      this.seekToSentence(time + SEEK_MARGIN)
    },
    seekToSentence(time) {
      this.readAlong?.followSeek(time)
      AbsAudioPlayer.seek({ value: time })
    },
    /**
     * Play the audio from the first sentence on the page
     */
    listenFromPage() {
      const pageTime = this.readAlong?.getPageTime() ?? null
      if (pageTime === null || this.$store.state.playerIsStartingPlayback) return

      const startTime = pageTime + SEEK_MARGIN
      if (this.isInPlayer) {
        this.seekToSentence(startTime)
        if (!this.$store.state.playerIsPlaying) AbsAudioPlayer.playPlayer()
      } else {
        // Downloaded books can't be cast
        const useServerItem = !this.localLibraryItemId || (this.$store.state.isCasting && this.serverLibraryItemId)
        const libraryItemId = useServerItem ? this.serverLibraryItemId : this.localLibraryItemId
        this.$store.commit('setPlayerIsStartingPlayback', libraryItemId)
        this.$eventBus.$emit('play-item', { libraryItemId, serverLibraryItemId: this.serverLibraryItemId, startTime })
        this.readAlong.resumeFollowing()
      }
    },
    /**
     * @param {object} payload
     * @param {string} payload.ebookLocation - CFI of the current location
     * @param {string} payload.ebookProgress - eBook Progress Percentage
     */
    async updateProgress(payload) {
      if (!this.keepProgress) return

      // Update local item
      if (this.localLibraryItemId) {
        const localPayload = {
          localLibraryItemId: this.localLibraryItemId,
          ...payload
        }
        const localResponse = await this.$db.updateLocalEbookProgress(localPayload)
        if (localResponse.localMediaProgress) {
          this.$store.commit('globals/updateLocalMediaProgress', localResponse.localMediaProgress)
        }
      }

      // Update server item
      if (this.serverLibraryItemId) {
        this.$nativeHttp.patch(`/api/me/progress/${this.serverLibraryItemId}`, payload).catch((error) => {
          console.error('EpubReader.updateProgress failed:', error)
        })
      }
    },
    getAllEbookLocationData() {
      const locations = []
      let totalSize = 0 // Total in bytes

      for (const key in localStorage) {
        if (!localStorage.hasOwnProperty(key) || !key.startsWith('ebookLocations-')) {
          continue
        }

        try {
          const ebookLocations = JSON.parse(localStorage[key])
          if (!ebookLocations.locations) throw new Error('Invalid locations object')

          ebookLocations.key = key
          ebookLocations.size = (localStorage[key].length + key.length) * 2
          locations.push(ebookLocations)
          totalSize += ebookLocations.size
        } catch (error) {
          console.error('Failed to parse ebook locations', key, error)
          localStorage.removeItem(key)
        }
      }

      // Sort by oldest lastAccessed first
      locations.sort((a, b) => a.lastAccessed - b.lastAccessed)

      return {
        locations,
        totalSize
      }
    },
    /** @param {string} locationString */
    checkSaveLocations(locationString) {
      const maxSizeInBytes = 3000000 // Allow epub locations to take up to 3MB of space
      const newLocationsSize = JSON.stringify({ lastAccessed: Date.now(), locations: locationString }).length * 2

      // Too large overall
      if (newLocationsSize > maxSizeInBytes) {
        console.error('Epub locations are too large to store. Size =', newLocationsSize)
        return
      }

      const ebookLocationsData = this.getAllEbookLocationData()

      let availableSpace = maxSizeInBytes - ebookLocationsData.totalSize

      // Remove epub locations until there is room for locations
      while (availableSpace < newLocationsSize && ebookLocationsData.locations.length) {
        const oldestLocation = ebookLocationsData.locations.shift()
        console.log(`Removing cached locations for epub "${oldestLocation.key}" taking up ${oldestLocation.size} bytes`)
        availableSpace += oldestLocation.size
        localStorage.removeItem(oldestLocation.key)
      }

      console.log(`Cacheing epub locations with key "${this.localStorageLocationsKey}" taking up ${newLocationsSize} bytes`)
      this.saveLocations(locationString)
    },
    /** @param {string} locationString */
    saveLocations(locationString) {
      localStorage.setItem(
        this.localStorageLocationsKey,
        JSON.stringify({
          lastAccessed: Date.now(),
          locations: locationString
        })
      )
    },
    loadLocations() {
      const locationsObjString = localStorage.getItem(this.localStorageLocationsKey)
      if (!locationsObjString) return null

      const locationsObject = JSON.parse(locationsObjString)

      // Remove invalid location objects
      if (!locationsObject.locations) {
        console.error('Invalid epub locations stored', this.localStorageLocationsKey)
        localStorage.removeItem(this.localStorageLocationsKey)
        return null
      }

      // Update lastAccessed
      this.saveLocations(locationsObject.locations)

      return locationsObject.locations
    },
    /** @param {string} location - CFI of the new location */
    relocated(location) {
      console.log(`[EpubReader] relocated ${location.start.cfi}`)
      if (this.inittingDisplay) {
        console.log(`[EpubReader] relocated but initting display ${location.start.cfi}`)
        return
      }
      this.currentLocationNum = location.start.location

      if (this.currentLocationCfi === location.start.cfi) {
        console.log(`[EpubReader] location already saved`, location.start.cfi)
        return
      }

      console.log(`[EpubReader] Saving new location ${location.start.cfi}`)
      this.currentLocationCfi = location.start.cfi

      if (location.end.percentage) {
        this.updateProgress({
          ebookLocation: location.start.cfi,
          ebookProgress: location.end.percentage
        })
        this.progress = Math.round(location.end.percentage * 100)
      } else {
        this.updateProgress({
          ebookLocation: location.start.cfi
        })
      }
    },
    initEpub() {
      this.progress = Math.round((this.userItemProgress?.ebookProgress || 0) * 100)

      /** @type {EpubReader} */
      const reader = this

      // Use axios to make request because we have token refresh logic in interceptor
      const customRequest = async (url) => {
        try {
          return this.$axios.$get(url, {
            responseType: 'arraybuffer'
          })
        } catch (error) {
          console.error('EpubReader.initEpub customRequest failed:', error)
          throw error
        }
      }

      console.log('[EpubReader] initEpub', reader.url)
      /** @type {ePub.Book} */
      reader.book = new ePub(reader.url, {
        width: window.innerWidth,
        height: window.innerHeight - this.readerHeightOffset,
        openAs: 'epub',
        requestMethod: this.isLocal ? null : customRequest
      })

      /** @type {ePub.Rendition} */
      reader.rendition = reader.book.renderTo('viewer', {
        width: window.innerWidth,
        height: window.innerHeight - this.readerHeightOffset,
        snap: true,
        manager: 'continuous',
        flow: 'paginated'
      })

      reader.book.ready.then(() => {
        console.log('%c [EpubReader] Book ready', 'color:cyan;')

        let displayCfi = reader.book.locations.start
        if (this.savedEbookLocation && reader.book.spine.get(this.savedEbookLocation)) {
          displayCfi = this.savedEbookLocation
        }

        reader.rendition.on('displayed', async () => {
          console.log('%c [EpubReader] Rendition displayed', 'color:blue;')

          // Overriding the needsSnap function in epubjs `snap.js` to fix a bug with scrollLeft being a decimal
          reader.rendition.manager.snapper.needsSnap = function () {
            let left = Math.round(this.scrollLeft)
            let snapWidth = this.layout.pageWidth * this.layout.divisor
            return left % snapWidth !== 0
          }
        })

        reader.rendition.on('rendered', (section, view) => {
          this.applyTheme()
          console.log('%c [EpubReader] Rendition rendered', 'color:red;', section, view)
        })

        // set up event listeners
        reader.rendition.on('relocated', reader.relocated)

        reader.rendition.on('displayError', (err) => {
          console.log('[EpubReader] Display error', err)
        })

        reader.rendition.on('touchstart', (event) => {
          this.$emit('touchstart', event)
        })
        reader.rendition.on('touchend', (event) => {
          this.$emit('touchend', event)
        })

        // load ebook cfi locations
        const savedLocations = this.loadLocations()
        if (savedLocations) {
          reader.book.locations.load(savedLocations)
          this.totalLocations = reader.book.locations.length()
        } else {
          reader.book.locations.generate(100).then(() => {
            this.totalLocations = reader.book.locations.length()
            this.currentLocationNum = reader.rendition.currentLocation()?.start.location || 0
            this.checkSaveLocations(reader.book.locations.save())
          })
        }

        // TODO: To get the correct page need to render twice. On book ready and after first display. Figure out why
        console.log(`[EpubReader] Displaying cfi ${displayCfi}`)
        this.currentLocationCfi = displayCfi
        reader.rendition.display(displayCfi).then(() => {
          reader.rendition.display(displayCfi).then(() => {
            this.inittingDisplay = false
            this.initReadAlong()
          })
        })
      })
    },
    applyTheme() {
      if (!this.rendition) return
      this.rendition.getContents().forEach((c) => {
        c.addStylesheetRules(this.themeRules)
      })
    },
    async screenOrientationChange() {
      if (this.isRefreshingUI) return
      this.isRefreshingUI = true
      const windowWidth = window.innerWidth
      this.refreshUI()

      // Window width does not always change right away. Wait up to 250ms for a change.
      // iPhone 10 on iOS 16 took between 100 - 200ms to update when going from portrait to landscape
      //   but landscape to portrait was immediate
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        if (window.innerWidth !== windowWidth) {
          this.refreshUI()
          break
        }
      }

      this.isRefreshingUI = false
    },
    refreshUI() {
      if (this.rendition?.resize) {
        this.rendition.resize(window.innerWidth, window.innerHeight - this.readerHeightOffset)
      }
    }
  },
  mounted() {
    this.initEpub()

    if (screen.orientation) {
      // Not available on ios
      screen.orientation.addEventListener('change', this.screenOrientationChange)
    } else {
      document.addEventListener('orientationchange', this.screenOrientationChange)
    }
    window.addEventListener('resize', this.screenOrientationChange)
  },
  beforeDestroy() {
    clearInterval(this.readAlongInterval)
    this.readAlong?.destroy()
    this.book?.destroy()

    if (screen.orientation) {
      // Not available on ios
      screen.orientation.removeEventListener('change', this.screenOrientationChange)
    } else {
      document.removeEventListener('orientationchange', this.screenOrientationChange)
    }
    window.removeEventListener('resize', this.screenOrientationChange)
  }
}
</script>

<style>
#epub-frame {
  height: calc(100% - 32px);
  max-height: calc(100% - 32px);
  overflow: hidden;
}
.reader-player-open #epub-frame {
  height: calc(100% - 132px);
  max-height: calc(100% - 132px);
  overflow: hidden;
}
</style>
