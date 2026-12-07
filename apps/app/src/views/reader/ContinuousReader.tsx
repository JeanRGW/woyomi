import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Episode } from '@woyomi/core'
import type { PageSeekRequest, PageView } from './reader-nav'
import { useT } from '../../i18n'
import { ReaderImage } from './ImagePage'
import { ignoreReaderKey } from './reader-keyboard'
import { ChapterClosureCard } from './ChapterClosureCard'

/** Fallback page aspect ratio (width / height) before natural dimensions are known. */
const DEFAULT_PAGE_RATIO = 0.7
/** Keep decoded bitmaps mounted only within a sliding window around the viewport. */
const WINDOW_BEHIND = 6
const WINDOW_AHEAD = 8
const EAGER_BEHIND = 1
const EAGER_AHEAD = 2

/**
 * Vertical long-strip reader. Single sizing control: `stripWidth` (% of the
 * screen); every image fills the column width with aspect preserved. Uses a
 * sliding image window with aspect-ratio placeholders and scroll-top delta
 * compensation so 100–300 page chapters stay smooth and within mobile RAM
 * budgets without eager-loading prefix storms.
 */
export function ContinuousReader({
  images,
  stripWidth,
  initialPage,
  seek,
  chapter,
  nextEpisode,
  autoNext,
  onNext,
  onBackToSeries,
  keyboardEnabled = true,
  onViewChange,
  onToggleChrome
}: {
  images: string[]
  stripWidth: number
  initialPage: number
  seek?: PageSeekRequest
  chapter?: Episode
  nextEpisode?: Episode
  autoNext?: boolean
  onNext?: () => void
  onBackToSeries?: () => void
  keyboardEnabled?: boolean
  onViewChange: (view: PageView) => void
  onToggleChrome: () => void
}) {
  const t = useT()
  const total = images.length
  const targetPage = Math.max(0, Math.min(initialPage, total - 1))

  const containerRef = useRef<HTMLDivElement>(null)
  const ratiosRef = useRef(new Map<number, number>()) // latest natural width/height
  const appliedRatiosRef = useRef(new Map<number, number>()) // last committed DOM width/height
  const [ratioVersion, setRatioVersion] = useState(0)
  const ratioFlushRaf = useRef<number | null>(null)
  const [activePage, setActivePage] = useState(targetPage)
  const [restored, setRestored] = useState(targetPage <= 0)
  const restoredRef = useRef(targetPage <= 0)
  const reportedPage = useRef(-1)
  const lastHandledSeekId = useRef<number | undefined>(seek?.requestId)
  const onViewChangeRef = useRef(onViewChange)
  useEffect(() => {
    onViewChangeRef.current = onViewChange
  })

  const scheduleRatioFlush = () => {
    if (ratioFlushRaf.current !== null) return
    ratioFlushRaf.current = requestAnimationFrame(() => {
      ratioFlushRaf.current = null
      setRatioVersion((v) => v + 1)
    })
  }

  useEffect(() => {
    return () => {
      if (ratioFlushRaf.current !== null) cancelAnimationFrame(ratioFlushRaf.current)
    }
  }, [])

  // Compensate scrollTop synchronously right after updated aspectRatio values
  // commit to the DOM, keeping reading position stable without CSS scroll-anchoring races.
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    let totalDelta = 0
    for (const [pageIdx, nextRatio] of ratiosRef.current) {
      const prevRatio = appliedRatiosRef.current.get(pageIdx) ?? DEFAULT_PAGE_RATIO
      if (Math.abs(nextRatio - prevRatio) < 0.005) {
        appliedRatiosRef.current.set(pageIdx, nextRatio)
        continue
      }
      const wrapper = el.querySelector<HTMLElement>(`[data-page="${pageIdx}"]`)
      if (wrapper && wrapper.offsetTop < el.scrollTop + 4) {
        const colWidth = wrapper.clientWidth
        if (colWidth > 0) {
          totalDelta += colWidth / nextRatio - colWidth / prevRatio
        }
      }
      appliedRatiosRef.current.set(pageIdx, nextRatio)
    }
    if (Math.abs(totalDelta) > 1) {
      el.scrollTop = Math.max(0, el.scrollTop + totalDelta)
    }
  }, [ratioVersion, stripWidth])

  // Restore directly to the placeholder slot for `targetPage` without forcing
  // pages 0..targetPage to eager-load simultaneously.
  useEffect(() => {
    const el = containerRef.current
    if (!el || targetPage <= 0) {
      restoredRef.current = true
      setRestored(true)
      return
    }
    const scrollToInitial = () => {
      const target = el.querySelector<HTMLElement>(`[data-page="${targetPage}"]`)
      if (target) {
        el.scrollTop = target.offsetTop
      }
      restoredRef.current = true
      setRestored(true)
      setActivePage(targetPage)
    }
    const raf = requestAnimationFrame(scrollToInitial)
    return () => cancelAnimationFrame(raf)
  }, [targetPage])

  // Scrubber seek: jump directly to the target page's slot and shift the mount window.
  useEffect(() => {
    if (!seek || seek.requestId === lastHandledSeekId.current) return
    lastHandledSeekId.current = seek.requestId
    const page = Math.min(total - 1, Math.max(0, Math.floor(seek.page)))
    restoredRef.current = true
    setRestored(true)
    setActivePage(page)
    const el = containerRef.current
    const target = el?.querySelector<HTMLElement>(`[data-page="${page}"]`)
    if (el && target) {
      el.scrollTop = target.offsetTop
    }
  }, [seek, total])

  // Derive current page from scroll position (viewport midpoint); never tear
  // down the listener per image load and never halt on an unloaded slot.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    let raf = 0
    const onScroll = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        if (!restoredRef.current) return
        const mid = el.scrollTop + el.clientHeight / 2
        let page = 0
        const children = el.querySelectorAll<HTMLElement>('[data-page]')
        for (const child of children) {
          if (child.offsetHeight <= 0) continue
          const idx = Number(child.dataset.page)
          if (child.offsetTop <= mid) page = idx
          else break
        }
        setActivePage((prev) => (prev === page ? prev : page))
        if (page !== reportedPage.current) {
          reportedPage.current = page
          onViewChangeRef.current({ start: page, count: 1, readingStart: page, readingEnd: page })
        }
      })
    }
    onScroll()
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(raf)
      el.removeEventListener('scroll', onScroll)
    }
  }, [total, restored])

  useEffect(() => {
    if (!keyboardEnabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (ignoreReaderKey(event)) return
      const el = containerRef.current
      if (!el) return
      const pageDelta = el.clientHeight * 0.85
      let top: number | undefined
      if (event.key === 'ArrowDown') top = 48
      else if (event.key === 'ArrowUp') top = -48
      else if (event.key === 'PageDown' || (event.key === ' ' && !event.shiftKey)) top = pageDelta
      else if (event.key === 'PageUp' || (event.key === ' ' && event.shiftKey)) top = -pageDelta
      else if (event.key === 'Home') top = -el.scrollHeight
      else if (event.key === 'End') top = el.scrollHeight
      if (top === undefined) return
      event.preventDefault()
      el.scrollBy({ top })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [keyboardEnabled])

  const windowStart = Math.max(0, activePage - WINDOW_BEHIND)
  const windowEnd = Math.min(total - 1, activePage + WINDOW_AHEAD)
  const eagerStart = Math.max(0, activePage - EAGER_BEHIND)
  const eagerEnd = Math.min(total - 1, activePage + EAGER_AHEAD)

  // strip width is always a % of the container width, centered; no rem cap so
  // 100% gives a full-bleed webtoon column
  const sizing = { width: `${stripWidth}%` }

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      className="relative flex h-full min-h-0 flex-col overflow-x-hidden overflow-y-auto overscroll-contain"
      style={{ touchAction: 'pan-y', overflowAnchor: 'none' }}
      onClick={onToggleChrome}
    >
      <div className="mx-auto flex flex-col items-stretch gap-1.5" style={sizing}>
        {images.map((src, i) => {
          const ratio = ratiosRef.current.get(i) ?? DEFAULT_PAGE_RATIO
          const inWindow = i >= windowStart && i <= windowEnd
          return (
            <div
              key={i}
              data-page={i}
              style={{ aspectRatio: String(ratio) }}
              className="w-full bg-surface/20"
            >
              {inWindow && (
                <ReaderImage
                  src={src}
                  alt={t('reader.pageAlt', { number: i + 1 })}
                  eager={i >= eagerStart && i <= eagerEnd}
                  className="block h-auto w-full"
                  onLoad={(e) => {
                    const img = e.currentTarget
                    if (img.naturalHeight <= 0) return
                    const nextRatio = img.naturalWidth / img.naturalHeight
                    const prevRatio = ratiosRef.current.get(i) ?? DEFAULT_PAGE_RATIO
                    ratiosRef.current.set(i, nextRatio)
                    if (Math.abs(nextRatio - prevRatio) >= 0.005) {
                      scheduleRatioFlush()
                    } else {
                      appliedRatiosRef.current.set(i, nextRatio)
                    }
                  }}
                />
              )}
            </div>
          )
        })}
        <div onClick={(e) => e.stopPropagation()}>
          <ChapterClosureCard
            chapter={chapter}
            nextEpisode={nextEpisode}
            autoNext={autoNext}
            canAutoAdvance={restored}
            onNext={onNext}
            onRestart={() => {
              const el = containerRef.current
              if (el) el.scrollTo({ top: 0, behavior: 'smooth' })
            }}
            onBackToSeries={onBackToSeries}
          />
        </div>
      </div>
    </div>
  )
}
