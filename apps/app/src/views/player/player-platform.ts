interface AndroidPlayerBridge {
  enter(autoRotate: boolean): void
  exit(): void
  setPlaying(playing: boolean): void
}

type ScreenOrientationWithLock = ScreenOrientation & {
  lock?: (orientation: 'landscape') => Promise<void>
}

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null
  webkitExitFullscreen?: () => Promise<void> | void
}

type FullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void
}

type WebKitVideoElement = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void
  webkitExitFullscreen?: () => void
  webkitDisplayingFullscreen?: boolean
  webkitSupportsFullscreen?: boolean
}

declare global {
  interface Window {
    woyomiPlayer?: AndroidPlayerBridge
  }
}

export function hasAndroidPlayerBridge(): boolean {
  return typeof window !== 'undefined' && window.woyomiPlayer !== undefined
}

export function enterAndroidPlayerMode(autoRotate: boolean): void {
  window.woyomiPlayer?.enter(autoRotate)
}

export function exitAndroidPlayerMode(): void {
  window.woyomiPlayer?.exit()
}

export function setAndroidPlayerPlaying(playing: boolean): void {
  window.woyomiPlayer?.setPlaying(playing)
}

function getFullscreenElement(): Element | null {
  const doc = document as FullscreenDocument
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null
}

export function canUsePlayerFullscreen(element: HTMLElement | null, video?: HTMLVideoElement | null): boolean {
  if (hasAndroidPlayerBridge()) return false
  const fsEl = element as FullscreenElement | null
  if (fsEl && (typeof fsEl.requestFullscreen === 'function' || typeof fsEl.webkitRequestFullscreen === 'function')) {
    return true
  }
  const wkVideo = video as WebKitVideoElement | null | undefined
  return !!wkVideo && typeof wkVideo.webkitEnterFullscreen === 'function' && wkVideo.webkitSupportsFullscreen !== false
}

export function isPlayerFullscreen(element: HTMLElement, video?: HTMLVideoElement | null): boolean {
  const current = getFullscreenElement()
  if (current === element) return true
  const wkVideo = video as WebKitVideoElement | null | undefined
  return !!wkVideo?.webkitDisplayingFullscreen
}

export function unlockPlayerOrientation(): void {
  try {
    screen.orientation?.unlock?.()
  } catch {
    // Orientation may already have been released with fullscreen.
  }
}

export async function enterPlayerFullscreen(
  element: HTMLElement,
  video?: HTMLVideoElement | null,
  autoRotate = true
): Promise<void> {
  const fsEl = element as FullscreenElement
  const wkVideo = video as WebKitVideoElement | null | undefined
  if (typeof fsEl.requestFullscreen === 'function') {
    await fsEl.requestFullscreen()
  } else if (typeof fsEl.webkitRequestFullscreen === 'function') {
    await fsEl.webkitRequestFullscreen()
  } else if (wkVideo && typeof wkVideo.webkitEnterFullscreen === 'function') {
    wkVideo.webkitEnterFullscreen()
    return
  } else {
    return
  }
  if (!autoRotate) return
  try {
    await (screen.orientation as ScreenOrientationWithLock)?.lock?.('landscape')
  } catch {
    // Browsers may reject orientation lock even after fullscreen.
  }
}

export async function exitPlayerFullscreen(video?: HTMLVideoElement | null): Promise<void> {
  const doc = document as FullscreenDocument
  const wkVideo = video as WebKitVideoElement | null | undefined
  if (doc.fullscreenElement && typeof doc.exitFullscreen === 'function') {
    await doc.exitFullscreen()
  } else if (doc.webkitFullscreenElement && typeof doc.webkitExitFullscreen === 'function') {
    await doc.webkitExitFullscreen()
  } else if (wkVideo?.webkitDisplayingFullscreen && typeof wkVideo.webkitExitFullscreen === 'function') {
    wkVideo.webkitExitFullscreen()
  }
  unlockPlayerOrientation()
}

export function canUsePictureInPicture(video: HTMLVideoElement): boolean {
  return !hasAndroidPlayerBridge()
    && !!document.pictureInPictureEnabled
    && typeof video.requestPictureInPicture === 'function'
    && typeof document.exitPictureInPicture === 'function'
}

export function isInPictureInPicture(video: HTMLVideoElement): boolean {
  return document.pictureInPictureElement === video
}

export async function enterPictureInPicture(video: HTMLVideoElement): Promise<void> {
  await video.requestPictureInPicture()
}

export async function exitPictureInPicture(): Promise<void> {
  if (document.pictureInPictureElement && typeof document.exitPictureInPicture === 'function') {
    await document.exitPictureInPicture()
  }
}

export async function requestScreenWakeLock(): Promise<WakeLockSentinel | undefined> {
  try {
    if (!('wakeLock' in navigator)) return undefined
    return await navigator.wakeLock.request('screen')
  } catch {
    return undefined
  }
}
