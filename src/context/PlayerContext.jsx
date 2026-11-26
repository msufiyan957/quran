import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { getSurah } from '../api/quran.js'
import { getAyahAudio } from '../api/quranWbw.js'
import { useSettings } from './SettingsContext.jsx'
import { useBookmarks } from './BookmarksContext.jsx'

const PlayerContext = createContext(null)

// Seeks to `ms` once the audio element's duration is known. Some reciters
// share one audio file across a whole surah, so playing a single ayah means
// seeking into it rather than loading a fresh clip.
//
// `freshSrc` marks that `audio.src` was just assigned, so playback is
// already starting at 0 on its own. In that case a seek-to-0 is not just
// redundant — on mobile it lands (via the 'loadedmetadata' listener below)
// a moment *after* the decoder has already started producing sound, and
// that extra seek mid-start is what was causing the first word of each
// ayah to audibly restart/double. Desktop's faster loadedmetadata timing
// hid this because the seek landed before any sound had played.
function seekTo(audio, ms, freshSrc = false) {
  if (freshSrc && !ms) return
  const seconds = ms / 1000
  if (!Number.isNaN(audio.duration)) {
    audio.currentTime = seconds
  } else {
    audio.addEventListener('loadedmetadata', () => { audio.currentTime = seconds }, { once: true })
  }
}

export function PlayerProvider({ children }) {
  const { settings } = useSettings()
  const { recordLastRead } = useBookmarks()
  const audioRef = useRef(null)
  const segmentsRef = useRef([])
  // Where the current ayah starts/ends within audio.src — both 0/null for a
  // reciter with one file per ayah, real offsets for a shared whole-surah file.
  const ayahBoundsRef = useRef({ startMs: 0, endMs: null })
  const endTriggeredRef = useRef(false)
  const [surah, setSurah] = useState(null)
  const [index, setIndex] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState(null)
  const [activeWordPosition, setActiveWordPosition] = useState(null)
  const [loopAyah, setLoopAyah] = useState(false)

  // Always-current snapshot for the "ended" handler to read, so it never
  // acts on a stale surah/index/loopAyah captured when it was last bound.
  const latestRef = useRef({})
  latestRef.current = { surah, index, loopAyah, continuousPlay: settings.continuousPlay }
  // The "ended" handler is bound once (see mount effect below) and must
  // never call the playAt closure from that first render directly — it
  // would freeze settings.reciter/translation at their mount-time values.
  const playAtRef = useRef(null)
  // Bumped on every playAt call so a slow-to-resolve call (common on mobile,
  // where getSurah/getAyahAudio can lag) can detect it's been superseded by a
  // newer tap and bail out instead of overwriting the newer ayah's audio/state.
  const playRequestIdRef = useRef(0)

  useEffect(() => {
    const audio = new Audio()
    audio.preload = 'auto'
    // Keeps audio classified as active media playback by the OS/browser, so
    // it survives screen lock and backgrounding instead of being suspended —
    // mirrors how Spotify/Apple Music show lock-screen transport controls.
    // Also the single source of truth for isPlaying, since lock-screen/
    // Bluetooth controls can start or stop playback outside of our own UI.
    audio.addEventListener('play', () => {
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing'
      setIsPlaying(true)
    })
    audio.addEventListener('pause', () => {
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'
      setIsPlaying(false)
    })
    audio.ontimeupdate = () => {
      const t = audio.currentTime * 1000
      const segments = segmentsRef.current
      if (segments.length) {
        const seg = segments.find(([, , start, end]) => t >= start && t < end)
        setActiveWordPosition(seg ? seg[1] : null)
      }
      const { endMs } = ayahBoundsRef.current
      if (endMs != null && !endTriggeredRef.current && t >= endMs) {
        endTriggeredRef.current = true
        audio.onended?.()
      }
    }
    // Bound once, for the lifetime of this audio element — reads latestRef
    // instead of closing over surah/index/loopAyah, so it's immune to any
    // timing gap between a state update and this handler being rebound.
    audio.onended = () => {
      const { loopAyah, surah, index, continuousPlay } = latestRef.current
      if (loopAyah) {
        endTriggeredRef.current = false
        // Pause before seeking back to the ayah start — some mobile browsers
        // keep emitting a trailing sliver of audio from the old position
        // while a seek is still settling, which is heard as a stutter/repeat.
        audio.pause()
        seekTo(audio, ayahBoundsRef.current.startMs)
        audio.play()
        return
      }
      if (!surah) return
      if (index + 1 < surah.ayahs.length) {
        playAtRef.current(surah.number, index + 1)
      } else if (continuousPlay && surah.number < 114) {
        playAtRef.current(surah.number + 1, 0)
      } else {
        setIsPlaying(false)
      }
    }
    audioRef.current = audio
    return () => audio.pause()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Stable across ayah-internal ticks (timeupdate only touches activeWordPosition,
  // not surah/index/settings), so components that receive `play` as a prop don't
  // re-render on every tick — critical for AyahCard, which React.memo relies on.
  const playAt = useCallback(async function playAt(surahNumber, idx) {
    const requestId = ++playRequestIdRef.current
    const isStale = () => playRequestIdRef.current !== requestId
    setError(null)
    setLoopAyah(false)
    setIsLoading(true)
    try {
      let s = surah
      if (!s || s.number !== surahNumber) {
        s = await getSurah(surahNumber, { translation: settings.translation })
        if (isStale()) return
        setSurah(s)
      }
      const ayah = s.ayahs[idx]
      if (!ayah) return
      const audioData = await getAyahAudio(settings.reciter, surahNumber, ayah.numberInSurah)
      if (isStale()) return
      setIndex(idx)
      setActiveWordPosition(null)
      segmentsRef.current = audioData.segments
      ayahBoundsRef.current = { startMs: audioData.startMs ?? 0, endMs: audioData.endMs ?? null }
      endTriggeredRef.current = false
      const audio = audioRef.current
      const freshSrc = audio.src !== audioData.url
      if (!freshSrc) {
        // Only pause for a same-source seek (advancing within a shared
        // whole-surah-file reciter, or loop-replay) — a seek alone doesn't
        // always silence the old position instantly on mobile. Assigning a
        // *new* `src` already stops output immediately per spec, and an
        // extra pause()-then-play() on the same element right before that
        // is what was causing some mobile browsers to replay the first
        // already-decoded word twice.
        audio.pause()
      } else {
        audio.src = audioData.url
      }
      seekTo(audio, audioData.startMs ?? 0, freshSrc)
      await audio.play()
      if (isStale()) return
      setIsPlaying(true)
      recordLastRead({
        surahNumber: s.number,
        surahName: s.englishName,
        numberInSurah: ayah.numberInSurah,
        totalAyahs: s.numberOfAyahs,
      })
    } catch (e) {
      if (isStale()) return
      setError('Could not play audio. Check your connection and try again.')
      setIsPlaying(false)
    } finally {
      if (!isStale()) setIsLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surah, settings.reciter, settings.translation, recordLastRead])
  playAtRef.current = playAt

  const togglePlayPause = useCallback(() => {
    const audio = audioRef.current
    if (!audio || !surah) return
    if (isPlaying) {
      audio.pause()
      setIsPlaying(false)
    } else {
      audio.play()
      setIsPlaying(true)
    }
  }, [surah, isPlaying])

  const goToNext = useCallback(() => {
    if (!surah) return
    if (index + 1 < surah.ayahs.length) {
      playAt(surah.number, index + 1)
    } else if (settings.continuousPlay && surah.number < 114) {
      playAt(surah.number + 1, 0)
    } else {
      setIsPlaying(false)
    }
  }, [surah, index, settings.continuousPlay, playAt])

  const goToPrev = useCallback(() => {
    if (!surah) return
    if (index > 0) {
      playAt(surah.number, index - 1)
    } else if (surah.number > 1) {
      playAt(surah.number - 1, 0)
    }
  }, [surah, index, playAt])

  // Keep the audio in sync when the user changes reciter or translation mid-playback
  useEffect(() => {
    if (!surah) return
    let cancelled = false
    ;(async () => {
      const wasPlaying = isPlaying
      try {
        const [s, audioData] = await Promise.all([
          getSurah(surah.number, { translation: settings.translation }),
          getAyahAudio(settings.reciter, surah.number, surah.ayahs[index].numberInSurah),
        ])
        if (cancelled) return
        setSurah(s)
        segmentsRef.current = audioData.segments
        ayahBoundsRef.current = { startMs: audioData.startMs ?? 0, endMs: audioData.endMs ?? null }
        endTriggeredRef.current = false
        setActiveWordPosition(null)
        const audio = audioRef.current
        if (audio) {
          const freshSrc = audio.src !== audioData.url
          if (freshSrc) audio.src = audioData.url
          seekTo(audio, audioData.startMs ?? 0, freshSrc)
          if (wasPlaying) audio.play()
        }
      } catch (e) {
        /* keep previous audio if refresh fails */
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.reciter, settings.translation])

  const currentAyah = surah ? surah.ayahs[index] : null

  // Lock-screen / notification-shade metadata, like a Spotify "now playing" card.
  useEffect(() => {
    if (!('mediaSession' in navigator) || !surah || !currentAyah) return
    navigator.mediaSession.metadata = new MediaMetadata({
      title: `${surah.englishName} — Ayah ${currentAyah.numberInSurah}`,
      artist: surah.englishNameTranslation || 'The Holy Quran',
      album: 'Assalamualaikum.org',
      artwork: [
        { src: '/icons/favicon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/icons/favicon-512.png', sizes: '512x512', type: 'image/png' },
      ],
    })
  }, [surah, currentAyah])

  // Lets the lock screen / Bluetooth / headset controls drive playback
  // directly, the same way Spotify and Apple Music respond to those buttons.
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    const audio = audioRef.current
    navigator.mediaSession.setActionHandler('play', () => audio?.play())
    navigator.mediaSession.setActionHandler('pause', () => audio?.pause())
    navigator.mediaSession.setActionHandler('stop', () => audio?.pause())
    navigator.mediaSession.setActionHandler('previoustrack', () => goToPrev())
    navigator.mediaSession.setActionHandler('nexttrack', () => goToNext())
    return () => {
      navigator.mediaSession.setActionHandler('play', null)
      navigator.mediaSession.setActionHandler('pause', null)
      navigator.mediaSession.setActionHandler('stop', null)
      navigator.mediaSession.setActionHandler('previoustrack', null)
      navigator.mediaSession.setActionHandler('nexttrack', null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surah, index, settings.continuousPlay])

  const value = useMemo(
    () => ({
      surah,
      index,
      currentAyah,
      isPlaying,
      isLoading,
      error,
      activeWordPosition,
      loopAyah,
      setLoopAyah,
      play: playAt,
      toggle: togglePlayPause,
      next: goToNext,
      prev: goToPrev,
    }),
    [surah, index, currentAyah, isPlaying, isLoading, error, activeWordPosition, loopAyah, playAt, togglePlayPause, goToNext, goToPrev]
  )

  return <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>
}

export function usePlayer() {
  const ctx = useContext(PlayerContext)
  if (!ctx) throw new Error('usePlayer must be used within PlayerProvider')
  return ctx
}
