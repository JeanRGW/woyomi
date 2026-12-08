import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isVideoType } from '@woyomi/core'
import { navigate } from '../App'
import { Banner, Btn, DownloadRowSkeleton, EmptyState, Modal, Page, PageHeader } from '../components'
import type { DownloadRecord, DownloadState } from '../downloads'
import { Icon } from '../icons'
import { formatBytes, formatEpisodeLabel } from '../format'
import { useLocale, useT } from '../i18n'
import { useToast } from '../toast'
import type { MessageKey } from '../i18n/messages'
import type { AppRuntime } from '../runtime'

const stateKeys: Record<DownloadState, MessageKey> = {
  queued: 'downloads.stateQueued',
  downloading: 'downloads.stateDownloading',
  complete: 'downloads.stateComplete',
  failed: 'downloads.stateFailed'
}

const stateSortOrder: Record<DownloadState, number> = {
  downloading: 0,
  queued: 1,
  failed: 2,
  complete: 3
}

function downloadProgress(record: DownloadRecord): number {
  if (record.state === 'complete') return 1
  if (record.totalBytes !== undefined && record.totalBytes > 0) {
    const progress = record.downloadedBytes / record.totalBytes
    return Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0
  }
  // For 1–2 track streaming downloads (e.g. DASH SegmentBase) where assetCount is
  // coarse, drive the bar smoothly from byte progress against estimatedTotalBytes.
  if (
    (record.kind === 'dash' || record.kind === 'hls')
    && record.assetCount <= 2
    && record.estimatedTotalBytes !== undefined
    && record.estimatedTotalBytes > 0
  ) {
    const progress = record.downloadedBytes / record.estimatedTotalBytes
    return Number.isFinite(progress) ? Math.min(0.98, Math.max(0, progress)) : 0
  }
  const progress = record.assetCount > 0 ? record.completedAssets / record.assetCount : 0
  return Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0
}

export function DownloadsView({ runtime }: { runtime: AppRuntime }) {
  const t = useT()
  const { showToast } = useToast()
  const locale = useLocale()
  const manager = runtime.downloads
  const [records, setRecords] = useState<DownloadRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [confirmDeleteRecord, setConfirmDeleteRecord] = useState<DownloadRecord>()
  const seqRef = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current
    setError('')
    try {
      const list = manager ? await manager.list() : []
      if (seqRef.current === seq) setRecords(list)
    } catch (e) {
      if (seqRef.current === seq) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (seqRef.current === seq) setLoading(false)
    }
  }, [manager])

  useEffect(() => {
    void refresh()
    const unsubscribe = manager?.subscribe(() => void refresh())
    return () => {
      seqRef.current += 1
      unsubscribe?.()
    }
  }, [manager, refresh])

  const queueRecords = useMemo(
    () =>
      records
        .filter((record) => record.state !== 'complete' || !record.dismissedFromQueue)
        .sort((a, b) => {
          const rankDiff = stateSortOrder[a.state] - stateSortOrder[b.state]
          if (rankDiff !== 0) return rankDiff
          if (a.state === 'complete') return b.updatedAt - a.updatedAt
          return a.createdAt - b.createdAt
        }),
    [records]
  )

  const visibleCompleteCount = useMemo(
    () => queueRecords.filter((record) => record.state === 'complete').length,
    [queueRecords]
  )
  const savedCompleteCount = useMemo(
    () => records.filter((record) => record.state === 'complete').length,
    [records]
  )

  async function deleteRecordFiles(record: DownloadRecord) {
    if (!manager) return
    try {
      await manager.remove(record.id)
      await runtime.cleanupMediaPage(record.media.id)
      showToast(t('downloads.deletedToast'), { icon: 'trash' })
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : String(err), { tone: 'error' })
    }
  }

  return (
    <Page>
      <PageHeader title={t('downloads.title')}>
        <Btn
          variant="ghost"
          onClick={() => void refresh()}
          disabled={!manager}
          aria-label={t('common.refresh')}
          title={t('common.refresh')}
        >
          <Icon name="refresh" size={16} />
          <span className="hidden sm:inline">{t('common.refresh')}</span>
        </Btn>
      </PageHeader>

      {error && <Banner tone="error">{error}</Banner>}

      {manager && visibleCompleteCount > 0 && (
        <div className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-line-soft bg-surface/70 px-3 py-2">
          <span className="text-xs font-semibold text-muted">
            {t('downloads.completedCount', { count: visibleCompleteCount })}
          </span>
          <Btn
            variant="soft"
            className="min-h-8 gap-1.5 px-3 text-xs"
            onClick={() => {
              void manager
                .dismissCompleted()
                .then(() => showToast(t('downloads.clearedCompletedToast'), { icon: 'check', tone: 'ok' }))
                .catch((err: unknown) => {
                  showToast(err instanceof Error ? err.message : String(err), { tone: 'error' })
                })
            }}
          >
            <Icon name="clear" size={14} />
            {t('downloads.clearCompleted')}
          </Btn>
        </div>
      )}

      {!manager ? (
        <EmptyState icon="download" title={t('downloads.webUnavailableTitle')} hint={t('downloads.webUnavailableHint')} />
      ) : loading && records.length === 0 ? (
        <DownloadRowSkeleton count={3} />
      ) : queueRecords.length === 0 ? (
        savedCompleteCount > 0 ? (
          <div className="flex flex-col items-center gap-4 rounded-2xl border border-dashed border-line px-6 py-14 text-center">
            <div className="grid size-12 place-items-center rounded-2xl bg-surface-2 text-muted">
              <Icon name="download" size={22} />
            </div>
            <div className="max-w-sm">
              <p className="font-bold">{t('downloads.queueEmptyTitle')}</p>
              <p className="mt-1 text-sm text-muted">
                {t('downloads.queueEmptyHint', { count: savedCompleteCount })}
              </p>
            </div>
            <Btn
              variant="primary"
              onClick={() => navigate({ name: 'library', filter: 'downloaded' })}
              className="gap-2"
            >
              <Icon name="library" size={16} />
              {t('downloads.viewInLibrary')}
            </Btn>
          </div>
        ) : (
          <EmptyState icon="download" title={t('downloads.emptyTitle')} hint={t('downloads.emptyHint')} />
        )
      ) : (
        <div className="flex flex-col gap-2">
          {queueRecords.map((record) => {
            const video = isVideoType(record.media.type)
            const progress = downloadProgress(record)
            const episodeLabel = formatEpisodeLabel(t, record.episode, video ? 'episode' : 'chapter')
            const downloadedText = formatBytes(record.downloadedBytes, locale)
            const totalText =
              record.state === 'complete'
                ? undefined
                : record.totalBytes !== undefined
                  ? formatBytes(record.totalBytes, locale)
                  : record.estimatedTotalBytes !== undefined
                    ? `~${formatBytes(record.estimatedTotalBytes, locale)}`
                    : undefined
            const bytes = totalText ? `${downloadedText} / ${totalText}` : downloadedText
            const byteLabel = t('downloads.bytes', { bytes })
            const segmentedVideo = record.kind === 'hls' || record.kind === 'dash'
            const showAssetProgress =
              record.totalBytes === undefined
              && record.assetCount > 0
              && record.state !== 'complete'
              && (!segmentedVideo || record.state === 'downloading')
            const assetLabel = showAssetProgress
              ? t(segmentedVideo ? 'downloads.progressSegments' : 'downloads.progressAssets', {
                  completed: record.completedAssets,
                  total: record.assetCount
                })
              : undefined

            return (
              <div
                key={record.id}
                className="flex flex-col gap-3 rounded-2xl border border-line-soft bg-surface px-3.5 py-3 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-bold">{record.media.title}</div>
                  <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs font-medium text-muted">
                    <span>{episodeLabel}</span>
                    {record.quality && <span>{t('downloads.quality', { quality: record.quality })}</span>}
                    <span
                      className={
                        record.state === 'failed'
                          ? 'text-danger'
                          : record.state === 'complete'
                            ? 'text-ok'
                            : record.state === 'downloading'
                              ? 'text-accent'
                              : undefined
                      }
                    >
                      {t(stateKeys[record.state])}
                    </span>
                  </div>
                  {record.state === 'failed' && record.error && (
                    <p className="mt-1 line-clamp-2 text-xs text-danger">{record.error}</p>
                  )}
                  <div className="mt-2.5 flex flex-col gap-1">
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full bg-surface-3"
                      role="progressbar"
                      aria-label={assetLabel ?? byteLabel}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(progress * 100)}
                    >
                      <div
                        className={`h-full rounded-full transition-[width] ${record.state === 'complete' ? 'bg-ok' : 'bg-accent'}`}
                        style={{ width: `${progress * 100}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums text-faint">
                      <span>{byteLabel}</span>
                      {assetLabel && <span>{assetLabel}</span>}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center justify-end gap-1.5">
                  {record.state === 'complete' && (
                    <>
                      <Btn
                        variant="soft"
                        className="size-10 px-0"
                        onClick={() =>
                          navigate({
                            name: video ? 'player' : 'reader',
                            sourceId: record.media.sourceId,
                            mediaId: record.media.mediaId,
                            episodeId: record.episode.id
                          })
                        }
                        aria-label={t('downloads.open')}
                        title={t('downloads.open')}
                      >
                        <Icon name={video ? 'play' : 'library'} size={16} />
                      </Btn>
                      <Btn
                        variant="soft"
                        className="size-10 px-0 text-muted hover:text-fg"
                        onClick={() => {
                          void manager.dismiss(record.id).catch((err: unknown) => {
                            showToast(err instanceof Error ? err.message : String(err), { tone: 'error' })
                          })
                        }}
                        aria-label={t('downloads.dismissFromList')}
                        title={t('downloads.dismissFromList')}
                      >
                        <Icon name="x" size={16} />
                      </Btn>
                    </>
                  )}
                  {record.state === 'failed' && (
                    <Btn
                      variant="soft"
                      className="size-10 px-0"
                      onClick={() => {
                        void manager.retry(record.id).catch((err: unknown) => {
                          showToast(err instanceof Error ? err.message : String(err), { tone: 'error' })
                        })
                      }}
                      aria-label={t('downloads.retry')}
                      title={t('downloads.retry')}
                    >
                      <Icon name="refresh" size={16} />
                    </Btn>
                  )}
                  <Btn
                    variant="ghost"
                    className="size-10 px-0 text-faint hover:text-danger"
                    onClick={() => {
                      if (record.state === 'complete') {
                        setConfirmDeleteRecord(record)
                      } else {
                        void deleteRecordFiles(record)
                      }
                    }}
                    disabled={!manager}
                    aria-label={t('downloads.deleteFiles')}
                    title={t('downloads.deleteFiles')}
                  >
                    <Icon name="trash" size={15} />
                  </Btn>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <Modal
        open={!!confirmDeleteRecord}
        onClose={() => setConfirmDeleteRecord(undefined)}
        labelledBy="delete-download-title"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="delete-download-title" className="text-lg font-bold">
            {t('downloads.deleteConfirmTitle')}
          </h2>
          <Btn
            variant="ghost"
            className="size-10 px-0"
            onClick={() => setConfirmDeleteRecord(undefined)}
            aria-label={t('common.close')}
            title={t('common.close')}
          >
            <Icon name="x" size={18} />
          </Btn>
        </div>
        {confirmDeleteRecord && (
          <>
            <p className="mt-2 text-sm text-muted">
              {t('downloads.deleteConfirmHint', {
                name: `${confirmDeleteRecord.media.title} — ${formatEpisodeLabel(
                  t,
                  confirmDeleteRecord.episode,
                  isVideoType(confirmDeleteRecord.media.type) ? 'episode' : 'chapter'
                )}`,
                size: formatBytes(confirmDeleteRecord.totalBytes ?? confirmDeleteRecord.downloadedBytes, locale)
              })}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <Btn variant="ghost" onClick={() => setConfirmDeleteRecord(undefined)}>
                {t('downloads.cancel')}
              </Btn>
              <Btn
                variant="danger"
                onClick={() => {
                  const target = confirmDeleteRecord
                  setConfirmDeleteRecord(undefined)
                  void deleteRecordFiles(target)
                }}
              >
                {t('downloads.deleteConfirmAction')}
              </Btn>
            </div>
          </>
        )}
      </Modal>
    </Page>
  )
}
