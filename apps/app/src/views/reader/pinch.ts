import { useEffect, useRef } from 'react'

export interface TouchReleaseInfo {
  dx: number
  dy: number
  vx: number // px/ms
  vy: number // px/ms
  moved: boolean
}

export interface TouchGestureHandlers {
  /** Called when a 2-pointer pinch gesture begins with the midpoint focus. */
  onPinchStart?(focus: { x: number; y: number }): void
  /** Pinch distance factor relative to gesture start (1 = unchanged). */
  onPinch?(factor: number, focus: { x: number; y: number }): void
  /** Called on any pointer down (e.g. to interrupt active momentum flings). */
  onPointerDown?(): void
  /** Single-pointer drag delta since the previous move event. */
  onPan?(dx: number, dy: number): void
  /** Called when single-pointer interaction ends, with total displacement and release velocity. */
  onRelease?(info: TouchReleaseInfo): void
}

const TAP_SLOP_PX = 8
const INTERACTIVE_TARGET_SELECTOR = 'button, a, input, select, textarea, [role="button"]'

/**
 * Pointer-events pinch + pan + release tracker for paged reader.
 * Handles two-pointer midpoint zoom and single-pointer velocity tracking while
 * leaving taps on interactive child controls (retry/closure buttons) intact.
 */
export function useTouchGestures<T extends HTMLElement>(
  dom: React.RefObject<T | null>,
  handlers: TouchGestureHandlers
): { moved: React.RefObject<boolean> } {
  const moved = useRef(false)
  const handlersRef = useRef(handlers)
  useEffect(() => {
    handlersRef.current = handlers
  })

  useEffect(() => {
    const el = dom.current
    if (!el) return

    const pointers = new Map<number, { x: number; y: number }>()
    const captured = new Set<number>()
    let startDist = 0
    let focus = { x: 0, y: 0 }
    let travel = 0
    let isPinching = false

    let startX = 0
    let startY = 0
    let lastMoveTime = 0
    let moveSamples: Array<{ x: number; y: number; time: number }> = []

    const capturePointer = (pointerId: number) => {
      if (captured.has(pointerId)) return
      try {
        el.setPointerCapture(pointerId)
        captured.add(pointerId)
      } catch {
        // ignore capture errors in unsupported environments
      }
    }

    const releasePointer = (pointerId: number) => {
      if (!captured.has(pointerId)) return
      captured.delete(pointerId)
      try {
        el.releasePointerCapture(pointerId)
      } catch {
        // ignore
      }
    }

    const dist = (): number => {
      const [a, b] = [...pointers.values()]
      return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0
    }

    const computeFocus = (): { x: number; y: number } | undefined => {
      const [p1, p2] = [...pointers.values()]
      if (!p1 || !p2) return undefined
      const rect = el.getBoundingClientRect()
      return { x: (p1.x + p2.x) / 2 - rect.left, y: (p1.y + p2.y) / 2 - rect.top }
    }

    const beginPinch = () => {
      isPinching = true
      moved.current = true
      startDist = dist()
      const nextFocus = computeFocus()
      if (nextFocus) {
        focus = nextFocus
        handlersRef.current.onPinchStart?.(focus)
      }
      for (const id of pointers.keys()) capturePointer(id)
    }

    const onPointerDown = (e: PointerEvent) => {
      // Never capture pointers starting on interactive buttons/links (e.g.
      // ImagePage retry button or ChapterClosureCard actions): capturing on the
      // ancestor retargets pointerup away from the button and suppresses click.
      const target = e.target instanceof Element ? e.target : null
      if (target?.closest(INTERACTIVE_TARGET_SELECTOR)) return

      handlersRef.current.onPointerDown?.()

      const now = performance.now()
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })

      if (pointers.size === 1) {
        travel = 0
        moved.current = false
        startX = e.clientX
        startY = e.clientY
        lastMoveTime = now
        moveSamples = [{ x: e.clientX, y: e.clientY, time: now }]
      } else if (pointers.size === 2) {
        beginPinch()
      }
    }

    const onPointerMove = (e: PointerEvent) => {
      const prev = pointers.get(e.pointerId)
      if (!prev) return
      const dx = e.clientX - prev.x
      const dy = e.clientY - prev.y
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
      travel += Math.abs(dx) + Math.abs(dy)
      if (travel > TAP_SLOP_PX) {
        moved.current = true
        capturePointer(e.pointerId)
      }

      const now = performance.now()
      lastMoveTime = now

      if (pointers.size === 2 && startDist > 0) {
        const nextFocus = computeFocus()
        if (nextFocus) focus = nextFocus
        handlersRef.current.onPinch?.(dist() / startDist, focus)
      } else if (pointers.size === 1 && !isPinching) {
        moveSamples.push({ x: e.clientX, y: e.clientY, time: now })
        while (moveSamples.length > 0 && now - moveSamples[0]!.time > 100) {
          moveSamples.shift()
        }
        if (moved.current) {
          handlersRef.current.onPan?.(dx, dy)
        }
      }
    }

    const onPointerEnd = (e: PointerEvent, cancelled = false) => {
      releasePointer(e.pointerId)

      const prev = pointers.get(e.pointerId)
      if (!prev && !cancelled) return
      const currentX = prev ? prev.x : e.clientX
      const currentY = prev ? prev.y : e.clientY

      pointers.delete(e.pointerId)

      if (cancelled) {
        for (const id of [...captured]) releasePointer(id)
        pointers.clear()
        isPinching = false
        startDist = 0
        moveSamples = []
        moved.current = true
        return
      }

      if (pointers.size === 0) {
        const now = performance.now()
        if (!isPinching) {
          const totalDx = currentX - startX
          const totalDy = currentY - startY
          let vx = 0
          let vy = 0
          if (now - lastMoveTime <= 80 && moveSamples.length > 0) {
            const oldest = moveSamples[0]!
            const sampleDt = now - oldest.time
            if (sampleDt > 10) {
              vx = (currentX - oldest.x) / sampleDt
              vy = (currentY - oldest.y) / sampleDt
            }
          }

          handlersRef.current.onRelease?.({
            dx: totalDx,
            dy: totalDy,
            vx,
            vy,
            moved: moved.current
          })
        }
        isPinching = false
        startDist = 0
        moveSamples = []
      } else if (pointers.size === 2 && isPinching) {
        // Re-baseline pinch distance on 3 -> 2 finger transition to prevent scale jump.
        beginPinch()
      } else if (pointers.size === 1) {
        startDist = 0
        const [remaining] = [...pointers.values()]
        if (remaining) {
          startX = remaining.x
          startY = remaining.y
          lastMoveTime = performance.now()
          moveSamples = [{ x: remaining.x, y: remaining.y, time: lastMoveTime }]
        }
      }
    }

    // Prevent iOS Safari native page pinch-zoom from fighting in-reader zoom.
    const preventNativePinch = (event: Event) => {
      event.preventDefault()
    }
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length >= 2) event.preventDefault()
    }

    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('pointermove', onPointerMove)
    el.addEventListener('pointerup', onPointerEnd)
    const onPointerCancel = (event: PointerEvent) => onPointerEnd(event, true)
    el.addEventListener('pointercancel', onPointerCancel)
    el.addEventListener('gesturestart', preventNativePinch, { passive: false })
    el.addEventListener('gesturechange', preventNativePinch, { passive: false })
    el.addEventListener('touchmove', onTouchMove, { passive: false })
    return () => {
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('pointermove', onPointerMove)
      el.removeEventListener('pointerup', onPointerEnd)
      el.removeEventListener('pointercancel', onPointerCancel)
      el.removeEventListener('gesturestart', preventNativePinch)
      el.removeEventListener('gesturechange', preventNativePinch)
      el.removeEventListener('touchmove', onTouchMove)
    }
  }, [dom])

  return { moved }
}
