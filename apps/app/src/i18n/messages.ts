import { isVideoType, type LibraryStatus, type MediaStatus, type MediaType } from '@woyomi/core'
import { pt } from './pt'

/**
 * Flat message keys, prefix-grouped by view/area. `en` defines the canonical
 * key set; `Messages` is the shape every locale must satisfy (typed full
 * coverage). Add a locale by adding `{ id, catalog }` to `messages`.
 */
const en = {
    // navigation
    'nav.main': 'Main navigation',
    'nav.browse': 'Browse',
    'nav.library': 'Library',
    'nav.history': 'History',
    'nav.plugins': 'Plugins',
    'nav.settings': 'Settings',

    // shared
    'common.back': 'Back',
    'common.goToLibrary': 'Go to library',
    'common.loading': 'Loading…',
    'common.loadingEngine': 'Loading engine…',
    'common.loadingChapter': 'Loading chapter…',
    'common.more': 'More',
    'common.refresh': 'Refresh',
    'common.refreshing': 'Refreshing…',
    'common.saved': 'Saved',
    'common.ok': 'OK',
    'common.failed': 'Failed',
    'common.testing': 'Testing…',
    'common.close': 'Close',
    'common.reload': 'Reload',
    'common.retry': 'Retry',
    'common.cancel': 'Cancel',
    'common.errorTitle': 'Something went wrong',
    'common.seen': 'seen',
    'common.markSeen': 'Mark seen',
    'common.markUnseen': 'Mark unseen',
    'common.native': 'native',
    'common.episode': 'Episode {number}',
    'common.chapter': 'Chapter {number}',
    'common.season': ' · S{season}',
    'common.title': ' — {title}',
    'common.version': 'v{version}',
    'toast.notifications': 'Notifications',
    'toast.dismiss': 'Dismiss',

    // media types
    'type.manga': 'manga',
    'type.anime': 'anime',
    'type.novel': 'novel',
    'type.movie': 'movie',
    'type.series': 'series',

    // library status / publication status
    'status.reading': 'reading',
    'status.watching': 'watching',
    'status.plan': 'plan',
    'status.planToWatch': 'plan to watch',
    'status.completed': 'completed',
    'status.dropped': 'dropped',
    'status.paused': 'paused',
    'status.onHold': 'on hold',
    'status.ongoing': 'ongoing',
    'status.hiatus': 'hiatus',
    'status.cancelled': 'cancelled',

    // browse
    'browse.home': 'Home',
    'browse.search': 'Search',
    'browse.allSources': 'All sources',
    'browse.singleSource': 'Single source',
    'browse.searchPlaceholder': 'Search titles…',
    'browse.searching': 'Searching…',
    'browse.searchEmptyTitle': 'Search every source at once',
    'browse.searchEmptyHint': 'Results are grouped per source. Pick a single source for paged results.',
    'browse.noResultsTitle': 'No results found',
    'browse.noResultsHint': 'Try a different search query or source.',
    'browse.homeEmptyTitle': 'Your home is empty',
    'browse.homeEmptyHint': 'Pin a source below and its sections will land here.',
    'browse.noHomeSources': 'No sources expose a homepage.',
    'browse.pin': 'Pin',
    'browse.unpin': 'Unpin',
    'browse.loadMore': 'Load more',
    'browse.loadMoreFrom': 'Load more from {name}',

    // library
    'library.all': 'All',
    'library.downloaded': 'Downloaded',
    'library.downloadedEmptyTitle': 'Nothing downloaded yet',
    'library.downloadedEmptyHint': 'Downloaded titles will appear here for offline reading and watching.',
    'library.emptyTitle': 'Nothing here yet',
    'library.emptyHint': 'Add titles from Browse and they will show up in your library.',
    'library.searchPlaceholder': 'Search library…',
    'library.allTypes': 'All types',
    'library.sort': 'Sort',
    'library.sortUpdated': 'Recently updated',
    'library.sortTitle': 'Title (A–Z)',
    'library.sortStatus': 'Status',
    'library.browseSources': 'Explore sources',
    'library.noMatchesTitle': 'No matches found',
    'library.noMatchesHint': 'Try changing your search or status filter.',

    // downloads
    'downloads.title': 'Downloads',
    'downloads.emptyTitle': 'Nothing downloaded yet',
    'downloads.emptyHint': 'Download a chapter or episode from its title page for offline access.',
    'downloads.webUnavailableTitle': 'Downloads require the desktop or mobile app',
    'downloads.webUnavailableHint': 'Offline downloads are not available in the browser build.',
    'downloads.stateQueued': 'Queued',
    'downloads.stateDownloading': 'Downloading',
    'downloads.stateComplete': 'Downloaded',
    'downloads.stateFailed': 'Failed',
    'downloads.download': 'Download',
    'downloads.chooseQuality': 'Choose download quality',
    'downloads.quality': '{quality}',
    'downloads.qualityWithSize': '{quality} (~{size})',
    'downloads.cancel': 'Cancel',
    'downloads.drmUnsupported': 'Offline download is unavailable because this stream is DRM-protected.',
    'downloads.liveUnsupported': 'Offline download is unavailable for live or unfinished streams.',
    'downloads.formatUnsupported': 'Offline download is unavailable for this episode’s stream format.',
    'downloads.bytes': '{bytes}',
    'downloads.progressAssets': '{completed} of {total} files',
    'downloads.progressSegments': '{completed} of {total} segments',
    'downloads.open': 'Open download',
    'downloads.retry': 'Retry download',
    'downloads.remove': 'Remove download',
    'downloads.dismissFromList': 'Remove from list (keeps downloaded files)',
    'downloads.deleteFiles': 'Delete downloaded files',
    'downloads.deleteConfirmTitle': 'Delete downloaded files?',
    'downloads.deleteConfirmHint': 'This removes the saved offline copy of {name} ({size}) from this device.',
    'downloads.deleteConfirmAction': 'Delete files',
    'downloads.deletedToast': 'Deleted downloaded files',
    'downloads.clearCompleted': 'Clear completed',
    'downloads.completedCount': '{count} completed',
    'downloads.completedCount.one': '{count} completed',
    'downloads.clearedCompletedToast': 'Cleared completed downloads from list',
    'downloads.queueEmptyTitle': 'No active downloads',
    'downloads.queueEmptyHint': '{count} downloaded items are available in your Library.',
    'downloads.queueEmptyHint.one': '{count} downloaded item is available in your Library.',
    'downloads.viewInLibrary': 'View downloaded in Library',
    'downloads.queuedToast': 'Added {name} to download queue',
    'downloads.queuedQualityToast': 'Added {name} ({quality}) to download queue',
    'downloads.viewDownloads': 'View',
    'downloads.probing': 'Checking stream qualities…',
    'downloads.higherQualityHint': 'Higher quality available ({quality}).',
    'downloads.qualityUnavailableHint': 'Preferred quality ({quality}) isn’t available for this episode.',
    'downloads.audioUnavailableHint': 'Preferred audio ({audio}) isn’t available for this episode.',
    'downloads.highestAvailable': 'Highest available',
    'downloads.highestAvailableWithOption': 'Highest available ({quality})',
    'downloads.preferredAudioLabel': 'Audio preference',
    'downloads.audioAny': 'Any',
    'downloads.audioSub': 'Sub',
    'downloads.audioDub': 'Dub',
    'downloads.alwaysSub': 'Always Sub',
    'downloads.alwaysDub': 'Always Dub',
    'downloads.rememberQuality': 'Remember quality choice',
    'downloads.rememberForTitle': 'This title',
    'downloads.rememberForSource': 'This source',
    'downloads.manageQualityPref': 'Download quality preference',
    'downloads.prefScopeTitleHint': 'Preferred quality order saved for this title. The first available quality is picked automatically.',
    'downloads.prefScopeSourceHint': 'Preferred quality order saved for this source. The first available quality is picked automatically.',
    'downloads.resetQualityPref': 'Reset preference',
    'downloads.defaultQualityOrderTitle': 'Preferred quality order',
    'downloads.defaultQualityOrderHint': 'Automatically pick the first available quality in this order when downloading videos. Leave empty to ask per title.',
    'downloads.customQualityPlaceholder': 'Add custom quality (e.g. 1080p, HD)…',
    'downloads.addQuality': 'Add',
    'downloads.moveUp': 'Move up',
    'downloads.moveDown': 'Move down',
    'downloads.removeQuality': 'Remove quality',

    // media detail
    'media.addToLibrary': 'Add to library…',
    'media.remove': 'Remove',
    'media.removeFromLibrary': 'Remove from library',
    'media.startReading': 'Start reading',
    'media.startWatching': 'Start watching',
    'media.resumeChapter': 'Resume Ch. {number}',
    'media.resumeEpisode': 'Resume Ep. {number}',
    'media.readMore': 'Read more',
    'media.readLess': 'Read less',
    'media.sortAsc': 'Oldest first',
    'media.sortDesc': 'Newest first',
    'media.filterChapters': 'Filter chapters…',
    'media.filterEpisodes': 'Filter episodes…',
    'media.episodeCount': '{count} episodes',
    'media.episodeCount.one': '{count} episode',
    'media.chapterCount': '{count} chapters',
    'media.chapterCount.one': '{count} chapter',
    'media.markAllSeen': 'Mark all seen',
    'media.markAllUnseen': 'Mark all unseen',
    'media.offlineSnapshot': 'Showing saved copy',
    'media.showMoreEpisodes': 'Show more ({count} remaining)',
    'media.showMoreEpisodes.one': 'Show more ({count} remaining)',

    // history
    'history.emptyTitle': 'Nothing watched or read yet',
    'history.emptyHint': 'Open a chapter or video and it will land here.',
    'history.resume': 'Resume',
    'history.remove': 'Remove from history',
    'history.today': 'Today',
    'history.yesterday': 'Yesterday',
    'history.thisWeek': 'This week',
    'history.earlier': 'Earlier',
    'history.clearAll': 'Clear history',
    'history.clearConfirmTitle': 'Clear watch & read history?',
    'history.clearConfirmHint': 'This will remove all items from your history. Your saved library and progress will remain intact.',
    'history.clearedToast': 'History cleared',
    'history.exploreLibrary': 'Go to library',

    // plugin store
    'store.addRepo': 'Add repo',
    'store.addRepoPlaceholder': 'Add repo URL (e.g. https://host/plugins)',
    'store.removeRepo': 'Remove repo {url}',
    'store.available': 'Available',
    'store.language': 'Language',
    'store.type': 'Type',
    'store.allLanguages': 'All',
    'store.allTypes': 'All types',
    'store.searchPlaceholder': 'Search plugins…',
    'store.updateAll': 'Update all ({count})',
    'store.updatedAllToast': 'Updated {count} plugins',
    'store.updatedAllToast.one': 'Updated {count} plugin',
    'store.emptyTitle': 'No plugins found',
    'store.emptyHint': 'Add a plugin repository URL above to discover installable sources.',
    'store.noMatchesTitle': 'No matching plugins',
    'store.noMatchesHint': 'Try changing your search keywords or filter.',
    'store.nsfw': 'NSFW',
    'store.installed': 'Installed',
    'store.update': 'Update ({version})',
    'store.install': 'Install',
    'store.installedMessage': 'Installed {name} {version}',
    'store.disclaimer': 'Woyomi does not host, bundle, or provide any media content and is not affiliated with third-party plugin repositories. You are responsible for the sources you add.',

    // settings
    'settings.plugins': 'Plugins',
    'settings.noPlugins': 'No plugins installed yet. Add one from the Plugins tab.',
    'plugin.origin.bundled': 'bundled',
    'plugin.origin.external': 'external',
    'settings.serverPlaceholder': 'https://your-server.example',
    'settings.uninstall': 'Uninstall',
    'settings.enable': 'Enable {name}',
    'settings.disable': 'Disable {name}',
    'settings.pluginSettings': 'Plugin settings',
    'settings.pluginOptions': 'Options from {count} plugins',
    'settings.pluginOptions.one': 'Options from {count} plugin',
    'settings.pluginOptionsGeneric': 'Per-source toggles and plugin options',
    'settings.webProxy': 'Web proxy (scrape)',
    'settings.webProxyHint': "Used in the browser build to fetch sources that don't allow CORS (e.g. HTML scrapers). Leave the URL empty to use direct fetch. Point it at a self-hosted server with ",
    'settings.webProxyHintCode': 'SCRAPE_ENABLED=true',
    'settings.webProxyHintEnd': '.',
    'settings.proxyUrl': 'Proxy server URL',
    'settings.proxyKey': 'Proxy key',
    'settings.proxyKeyPlaceholder': 'Key (optional, matches SCRAPE_TOKEN)',
    'settings.saveProxy': 'Save proxy',
    'settings.testConnection': 'Test connection',
    'settings.librarySync': 'Library sync',
    'settings.syncHint': 'Sync library, progress, and history with a self-hosted Woyomi server.',
    'settings.syncServer': 'Sync server URL',
    'settings.syncUser': 'Sync user',
    'settings.syncUserPlaceholder': 'User',
    'settings.syncToken': 'Sync token',
    'settings.syncTokenPlaceholder': 'Token',
    'settings.saveSync': 'Save sync',
    'settings.push': 'Push now',
    'settings.pull': 'Pull now',
    'settings.autoSyncOn': 'Auto-sync on',
    'settings.autoSyncOff': 'Auto-sync off',
    'settings.syncOnOpen': 'Syncs on app open and after each library change',
    'settings.syncManual': 'Syncing manually only',
    'settings.syncing': 'Syncing…',
    'settings.data': 'Data',
    'settings.exportLibrary': 'Export library',
    'settings.importLibrary': 'Import library',
    'settings.importSuccess': 'Library imported',
    'settings.importError': 'Import failed: {error}',
    'settings.enterServerUrl': 'Enter a server URL first',
    'settings.enterServerAndUser': 'Enter a server URL and user first',
    'settings.language': 'Language',
    'settings.lang.en': 'English',
    'settings.lang.pt': 'Português',
    'settings.about': 'About',
    'settings.privacyPolicy': 'Privacy policy',
    'settings.privacyHint': 'Woyomi stores your library locally and collects no analytics or telemetry.',

    // plugin settings
    'pluginSettings.title': 'Plugin settings',
    'pluginSettings.subtitle': 'Every option exposed by your installed plugins, in one place.',
    'pluginSettings.emptyTitle': 'Nothing to configure',
    'pluginSettings.emptyHint': 'Installed plugins do not expose any settings yet.',
    'pluginSettings.sources': 'Sources',

    // player
    'player.loading': 'Loading video…',
    'player.playing': 'Playing…',
    'player.episodeNotFound': 'Episode not found',
    'player.metadataLoadFailed': 'Could not load this episode.',
    'player.noStreams': 'No playable streams returned.',
    'player.play': 'Play',
    'player.pause': 'Pause',
    'player.buffering': 'Buffering',
    'player.pausedStatus': 'Playback paused',
    'player.endedStatus': 'Playback ended',
    'player.replay': 'Replay',
    'player.seekBack': 'Back {seconds} seconds',
    'player.seekForward': 'Forward {seconds} seconds',
    'player.seekBackFeedback': '−{seconds}s',
    'player.seekForwardFeedback': '+{seconds}s',
    'player.timeline': 'Playback position',
    'player.live': 'LIVE',
    'player.jumpToLive': 'Jump to live',
    'player.previousEpisode': 'Previous episode',
    'player.nextEpisode': 'Next episode',
    'player.mute': 'Mute',
    'player.unmute': 'Unmute',
    'player.volume': 'Volume',
    'player.episodes': 'Episodes',
    'player.captions': 'Captions',
    'player.captionsOff': 'Off',
    'player.audio': 'Audio',
    'player.speed': 'Speed',
    'player.quality': 'Quality',
    'player.qualityAuto': 'Auto',
    'player.pictureInPicture': 'Picture in picture',
    'player.fullscreen': 'Fullscreen',
    'player.exitFullscreen': 'Exit fullscreen',
    'player.lock': 'Lock controls',
    'player.unlock': 'Unlock controls',
    'player.swipeToUnlock': 'Swipe to unlock',
    'player.settings': 'Player settings',
    'player.fit': 'Video fit',
    'player.fitScreen': 'Fit screen',
    'player.fitCrop': 'Crop to fill',
    'player.autoNext': 'Play next episode automatically',
    'player.autoRotate': 'Rotate phones to landscape',
    'player.offline': 'Offline',
    'player.resumedAt': 'Resumed at {time}',
    'player.startOver': 'Start over',
    'player.retry': 'Retry',
    'player.chooseSource': 'Choose source',
    'player.playbackFailed': 'Video playback failed',
    'player.streamLoadFailed': 'Could not load video streams.',
    'player.hlsUnsupported': 'This device cannot play this HLS stream.',
    'player.dashUnsupported': 'This device cannot play this DASH stream.',
    'player.tryingAnotherStream': 'Trying another stream…',
    'player.reloadingStream': 'Reloading stream…',
    'player.skippingUnplayable': 'Skipping an unplayable section…',
    'player.nextUnavailableOffline': 'The next episode is not downloaded.',
    'player.episodeUnavailableOffline': 'This episode is not downloaded.',
    'player.nextIn': 'Next episode in {seconds}s',
    'player.playNext': 'Play next',
    'player.cancelAutoNext': 'Cancel',

    // reader
    'reader.emptyChapter': 'This chapter has no viewable content.',
    'reader.chapters': 'Chapters',
    'reader.readerSettings': 'Reader settings',
    'reader.strip': 'Strip',
    'reader.pages': 'Pages',
    'reader.prevChapter': 'Previous chapter',
    'reader.nextChapter': 'Next chapter',
    'reader.zoomIn': 'Zoom in',
    'reader.zoomOut': 'Zoom out',
    'reader.resetZoom': 'Reset zoom',
    'reader.readingMode': 'Reading mode',
    'reader.direction': 'Direction',
    'reader.rightToLeft': 'Right to left',
    'reader.leftToRight': 'Left to right',
    'reader.vertical': 'Vertical',
    'reader.fit': 'Fit',
    'reader.fitScreen': 'Fit screen',
    'reader.fitWidth': 'Fit width',
    'reader.background': 'Background',
    'reader.ink': 'Ink',
    'reader.black': 'Black',
    'reader.sepia': 'Sepia',
    'reader.tapToNavigate': 'Tap to navigate',
    'reader.stripWidth': 'Strip width',
    'reader.doublePage': 'Double page',
    'reader.autoAdvance': 'Auto-advance to next chapter',
    'reader.pageFailed': 'Page failed to load',
    'reader.tapToRetry': 'Tap to retry',
    'reader.pageAlt': 'page {number}',
    'reader.titleOverride': 'Custom layout for this title',
    'reader.fontFamily': 'Font',
    'reader.fontSerif': 'Serif',
    'reader.fontSans': 'Sans-serif',
    'reader.fontSize': 'Font size',
    'reader.fontSizeValue': '{value}px',
    'reader.lineHeight': 'Line height',
    'reader.lineHeightValue': '{value}',
    'reader.columnWidth': 'Column width',
    'reader.columnWidthValue': '{value}ch',
    'reader.paragraphSpacing': 'Paragraph spacing',
    'reader.paragraphSpacingValue': '{value}em',
    'reader.stripWidthValue': '{value}%',
    'reader.keepAwake': 'Keep screen awake',
    'reader.seek': 'Seek through chapter',
    'reader.progressPercent': '{value}% read',
    'reader.chapterCompleted': 'Chapter {number} completed',
    'reader.nextChapterTitle': 'Next: Chapter {number}',
    'reader.readNextNow': 'Read next now',
    'reader.readNextChapter': 'Read next chapter',
    'reader.cancelAutoAdvance': 'Cancel',
    'reader.nextIn': 'Next chapter in {seconds}s',
    'reader.caughtUpTitle': "You're all caught up!",
    'reader.caughtUpHint': "You've reached the latest available chapter.",
    'reader.returnToSeries': 'Return to series',
    'reader.restartChapter': 'Restart chapter',
    'reader.endOfChapter': 'End of chapter'
} as const

export const messages = { en, pt } as const

export type LocaleId = keyof typeof messages
export type MessageKey = keyof typeof en

/** The shape a locale catalog must satisfy (used by future locale files). */
export type Messages = Record<MessageKey, string>

const numberFormatCache = new Map<LocaleId, Intl.NumberFormat>()

function getNumberFormatter(locale: LocaleId): Intl.NumberFormat {
  let formatter = numberFormatCache.get(locale)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale)
    numberFormatCache.set(locale, formatter)
  }
  return formatter
}

/** Looks up a message, falling back to English for missing locale/key. */
export function translate(locale: LocaleId, key: MessageKey, params?: Record<string, string | number>): string {
  const table = messages[locale] ?? messages.en
  let text: string = table[key] ?? messages.en[key] ?? key
  // Plural: the base key is the "other" form; `key.one` overrides for count === 1.
  if (params?.count === 1) {
    const oneKey = `${key}.one` as MessageKey
    const oneText = (oneKey in table ? table[oneKey] : undefined) ?? (oneKey in messages.en ? messages.en[oneKey] : undefined)
    if (oneText !== undefined) text = oneText
  }
  if (params) {
    // Numbers use the locale's formatting (e.g. pt-BR "1.000", not "1000").
    // Single-pass replacement prevents user values containing `{other}` from re-interpolating.
    const formatNumber = getNumberFormatter(locale)
    text = text.replace(/\{(\w+)\}/g, (match, name: string) => {
      if (!Object.prototype.hasOwnProperty.call(params, name)) return match
      const value = params[name]
      if (value === undefined) return match
      return typeof value === 'number' ? formatNumber.format(value) : value
    })
  }
  return text
}

const LIBRARY_STATUS_KEY: Record<LibraryStatus, { read: MessageKey; video: MessageKey }> = {
  reading: { read: 'status.reading', video: 'status.watching' },
  plan: { read: 'status.plan', video: 'status.planToWatch' },
  completed: { read: 'status.completed', video: 'status.completed' },
  dropped: { read: 'status.dropped', video: 'status.dropped' },
  paused: { read: 'status.paused', video: 'status.onHold' }
}

export function libraryStatusLabelKey(status: LibraryStatus, mediaType: MediaType): MessageKey {
  return isVideoType(mediaType) ? LIBRARY_STATUS_KEY[status].video : LIBRARY_STATUS_KEY[status].read
}

/** Library filter chips have no single media type, so they use the reading wording. */
export function libraryStatusFilterKey(status: LibraryStatus): MessageKey {
  return LIBRARY_STATUS_KEY[status].read
}

const MEDIA_STATUS_KEY: Record<MediaStatus, MessageKey> = {
  ongoing: 'status.ongoing',
  completed: 'status.completed',
  hiatus: 'status.hiatus',
  cancelled: 'status.cancelled'
}

export function mediaStatusLabelKey(status: MediaStatus): MessageKey {
  return MEDIA_STATUS_KEY[status]
}

export const MEDIA_TYPE_KEY: Record<MediaType, MessageKey> = {
  manga: 'type.manga',
  anime: 'type.anime',
  novel: 'type.novel',
  movie: 'type.movie',
  series: 'type.series'
}

export function mediaTypeLabelKey(type: MediaType): MessageKey {
  return MEDIA_TYPE_KEY[type]
}

/** Self-named locale label (e.g. "English" stays English in every catalog). */
const LOCALE_NAME_KEY: Record<LocaleId, MessageKey> = {
  en: 'settings.lang.en',
  pt: 'settings.lang.pt'
}

export function localeNameKey(locale: LocaleId): MessageKey {
  return LOCALE_NAME_KEY[locale]
}
