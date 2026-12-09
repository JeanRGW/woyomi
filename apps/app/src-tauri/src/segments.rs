use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use tokio::io::AsyncWriteExt;
use tokio::sync::{watch, Mutex};

use crate::aes128::decrypt_cbc_pkcs7;
use crate::{
    allowed_content_type, downloads_root, is_same_site_url, require_main_webview, validate_file_id,
    validate_target_url, AppState, DownloadAssetStatus, DownloadJob, DownloadKey, DownloadState,
    STRIPPED_FETCH_HEADERS,
};

const MAX_TRACKS: usize = 16;
const MAX_TOTAL_SEGMENTS: usize = 20_000;
const MAX_MANIFEST_XML_BYTES: usize = 512 * 1024;
const MAX_BUFFERED_SEGMENT_BYTES: usize = 64 * 1024 * 1024;
/// Soft cap on total buffered (downloaded but not yet written) bytes in memory.
const MAX_BUFFERED_WINDOW_BYTES: usize = 48 * 1024 * 1024;
const MAX_KEY_BYTES: usize = 64;
const SEGMENT_CONCURRENCY: usize = 4;
const MAX_INFLIGHT_WINDOW: usize = 8;
const MAX_SEGMENT_ATTEMPTS: usize = 3;
const MAX_SEGMENT_REDIRECTS: usize = 10;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SegmentTrackKind {
    Video,
    Audio,
    Subtitle,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SegmentDownloadItem {
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) range_start: Option<u64>,
    #[serde(default)]
    pub(crate) range_length: Option<u64>,
    #[serde(default)]
    pub(crate) duration: f64,
    #[serde(default)]
    pub(crate) discontinuity: bool,
    #[serde(default)]
    pub(crate) key_url: Option<String>,
    #[serde(default)]
    pub(crate) key_iv: Option<[u8; 16]>,
    #[serde(default)]
    pub(crate) key_send_headers: bool,
    #[serde(default)]
    pub(crate) send_headers: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SegmentTrackPlan {
    pub(crate) kind: SegmentTrackKind,
    pub(crate) asset_index: u32,
    #[serde(default)]
    pub(crate) playlist_index: Option<u32>,
    pub(crate) media_type: String,
    #[serde(default)]
    pub(crate) init_segment: Option<SegmentDownloadItem>,
    pub(crate) segments: Vec<SegmentDownloadItem>,
    #[serde(default)]
    pub(crate) name: Option<String>,
    #[serde(default)]
    pub(crate) language: Option<String>,
    #[serde(default)]
    pub(crate) is_default: bool,
    #[serde(default)]
    pub(crate) autoselect: bool,
    #[serde(default)]
    pub(crate) bandwidth: Option<u64>,
    #[serde(default)]
    pub(crate) resolution: Option<String>,
    #[serde(default)]
    pub(crate) codecs: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum LocalManifestSpec {
    Hls {
        #[serde(rename = "playlistIndex")]
        playlist_index: u32,
    },
    Dash {
        #[serde(rename = "playlistIndex")]
        playlist_index: u32,
        #[serde(rename = "mpdXml")]
        mpd_xml: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartDownloadSegmentsArgs {
    pub(crate) file_id: String,
    pub(crate) index: u32,
    #[serde(default)]
    pub(crate) headers: HashMap<String, String>,
    pub(crate) tracks: Vec<SegmentTrackPlan>,
    pub(crate) manifest: LocalManifestSpec,
}

struct RecordedSegment {
    offset: u64,
    length: u64,
    duration: f64,
    discontinuity: bool,
}

struct TrackDownloadResult {
    init_range: Option<(u64, u64)>,
    segments: Vec<RecordedSegment>,
}

fn is_valid_resolution(value: &str) -> bool {
    let Some((w, h)) = value.split_once('x').or_else(|| value.split_once('X')) else {
        return false;
    };
    !w.is_empty()
        && !h.is_empty()
        && w.len() <= 6
        && h.len() <= 6
        && w.bytes().all(|b| b.is_ascii_digit())
        && h.bytes().all(|b| b.is_ascii_digit())
}

fn validate_segment_item(item: &SegmentDownloadItem) -> Result<(), String> {
    validate_target_url(&item.url, false)?;
    match (item.range_start, item.range_length) {
        (None, None) => {}
        (Some(start), Some(length)) => {
            if length == 0 || start.checked_add(length - 1).is_none() {
                return Err("invalid segment byte range".to_string());
            }
        }
        _ => return Err("segment byte range requires both start and length".to_string()),
    }
    if let Some(key_url) = &item.key_url {
        validate_target_url(key_url, false)?;
        if item.key_iv.is_none() {
            return Err("encrypted segment is missing IV".to_string());
        }
    }
    Ok(())
}

pub(crate) fn validate_segment_plan(
    tracks: &[SegmentTrackPlan],
    manifest: &LocalManifestSpec,
) -> Result<u32, String> {
    if tracks.is_empty() || tracks.len() > MAX_TRACKS {
        return Err(format!("invalid track count: {}", tracks.len()));
    }

    let mut used_indices = HashSet::new();
    let manifest_playlist_index = match manifest {
        LocalManifestSpec::Hls { playlist_index } => *playlist_index,
        LocalManifestSpec::Dash {
            playlist_index,
            mpd_xml,
        } => {
            if mpd_xml.trim().is_empty() || mpd_xml.len() > MAX_MANIFEST_XML_BYTES {
                return Err("invalid DASH manifest size".to_string());
            }
            *playlist_index
        }
    };
    used_indices.insert(manifest_playlist_index);

    let multi_track_hls =
        matches!(manifest, LocalManifestSpec::Hls { .. }) && tracks.len() > 1;
    let mut has_video = false;
    let mut total_segments: usize = 0;

    for track in tracks {
        if track.kind == SegmentTrackKind::Video {
            has_video = true;
        }
        if !allowed_content_type(&track.media_type) {
            return Err(format!("unsupported track media type: {}", track.media_type));
        }
        if let Some(res) = track.resolution.as_deref().filter(|r| !r.is_empty()) {
            if !is_valid_resolution(res) {
                return Err(format!("invalid track resolution: {res}"));
            }
        }
        if !used_indices.insert(track.asset_index) {
            return Err(format!("duplicate download asset index: {}", track.asset_index));
        }
        if multi_track_hls {
            let Some(pl_idx) = track.playlist_index else {
                return Err("multi-track HLS requires per-track playlistIndex".to_string());
            };
            if !used_indices.insert(pl_idx) {
                return Err(format!("duplicate download playlist index: {pl_idx}"));
            }
        }
        if track.segments.is_empty() {
            return Err("track has no segments".to_string());
        }
        if let Some(init) = &track.init_segment {
            validate_segment_item(init)?;
            total_segments = total_segments
                .checked_add(1)
                .ok_or_else(|| "segment count overflow".to_string())?;
        }
        for segment in &track.segments {
            validate_segment_item(segment)?;
        }
        total_segments = total_segments
            .checked_add(track.segments.len())
            .ok_or_else(|| "segment count overflow".to_string())?;
        if total_segments > MAX_TOTAL_SEGMENTS {
            return Err(format!(
                "segment count {total_segments} exceeds limit {MAX_TOTAL_SEGMENTS}"
            ));
        }
    }

    if matches!(manifest, LocalManifestSpec::Hls { .. }) && !has_video {
        return Err("HLS download requires a video track".to_string());
    }

    u32::try_from(total_segments).map_err(|_| "segment count overflow".to_string())
}

pub(crate) async fn start_download_segments_impl(
    webview: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    args: StartDownloadSegmentsArgs,
) -> Result<(), String> {
    require_main_webview(&webview)?;
    validate_file_id(&args.file_id)?;
    let total_segments = validate_segment_plan(&args.tracks, &args.manifest)?;

    let directory = downloads_root(&app)?.join(&args.file_id);
    let key: DownloadKey = (args.file_id.clone(), args.index);
    let (cancel, cancelled) = watch::channel(false);
    let client = state.segment_client.clone();
    let jobs = state.jobs.clone();

    let mut job_map = jobs.lock().await;
    if job_map
        .get(&key)
        .is_some_and(|job| job.status.state == DownloadState::Downloading)
    {
        return Err("asset is already downloading".to_string());
    }
    job_map.retain(|_, job| job.status.state == DownloadState::Downloading);
    job_map.insert(
        key.clone(),
        DownloadJob {
            status: DownloadAssetStatus {
                state: DownloadState::Downloading,
                downloaded_bytes: 0,
                total_bytes: None,
                content_type: Some(match &args.manifest {
                    LocalManifestSpec::Hls { .. } => "application/vnd.apple.mpegurl".to_string(),
                    LocalManifestSpec::Dash { .. } => "application/dash+xml".to_string(),
                }),
                error: None,
                completed_segments: Some(0),
                total_segments: Some(total_segments),
            },
            cancel,
        },
    );
    drop(job_map);

    let headers = Arc::new(args.headers);
    let tracks = args.tracks;
    let manifest = args.manifest;

    tauri::async_runtime::spawn(async move {
        let mut part_files: Vec<(PathBuf, PathBuf)> = Vec::new();
        let mut committed_finals: Vec<PathBuf> = Vec::new();
        let outcome = run_segment_download(
            client,
            jobs.clone(),
            key.clone(),
            cancelled,
            headers,
            tracks,
            manifest,
            directory,
            &mut part_files,
            &mut committed_finals,
            false,
        )
        .await;

        if let Err(error) = outcome {
            for (part_path, _) in &part_files {
                if let Err(rm_err) = tokio::fs::remove_file(part_path).await {
                    if rm_err.kind() != std::io::ErrorKind::NotFound {
                        eprintln!("downloads: clean up partial segment file: {rm_err}");
                    }
                }
            }
            for final_path in &committed_finals {
                if let Err(rm_err) = tokio::fs::remove_file(final_path).await {
                    if rm_err.kind() != std::io::ErrorKind::NotFound {
                        eprintln!("downloads: roll back committed segment file: {rm_err}");
                    }
                }
            }
            let mut jobs = jobs.lock().await;
            if let Some(job) = jobs.get_mut(&key) {
                if *job.cancel.borrow() {
                    job.status.state = DownloadState::Cancelled;
                    job.status.error = None;
                } else {
                    job.status.state = DownloadState::Failed;
                    job.status.error = Some(error);
                }
            }
        }
    });

    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_segment_download(
    client: reqwest::Client,
    jobs: Arc<Mutex<HashMap<DownloadKey, DownloadJob>>>,
    key: DownloadKey,
    mut cancelled: watch::Receiver<bool>,
    headers: Arc<HashMap<String, String>>,
    tracks: Vec<SegmentTrackPlan>,
    manifest: LocalManifestSpec,
    directory: PathBuf,
    part_files: &mut Vec<(PathBuf, PathBuf)>,
    committed_finals: &mut Vec<PathBuf>,
    allow_private: bool,
) -> Result<(), String> {
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }
    tokio::fs::create_dir_all(&directory)
        .await
        .map_err(|e| format!("create download directory: {e}"))?;
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }

    let mut key_cache: HashMap<String, [u8; 16]> = HashMap::new();
    let mut track_results: Vec<TrackDownloadResult> = Vec::with_capacity(tracks.len());
    let mut completed_segments: u32 = 0;
    let mut total_downloaded_bytes: u64 = 0;

    for track in &tracks {
        let part_path = directory.join(format!("{}.part", track.asset_index));
        let final_path = directory.join(track.asset_index.to_string());
        part_files.push((part_path.clone(), final_path));

        let is_single_streaming = track.init_segment.is_none()
            && track.segments.len() == 1
            && track.segments[0].key_url.is_none()
            && track.kind != SegmentTrackKind::Subtitle;

        let result = if is_single_streaming {
            download_single_streaming_segment(
                &client,
                &jobs,
                &key,
                &mut cancelled,
                &headers,
                &track.segments[0],
                &part_path,
                total_downloaded_bytes,
                completed_segments,
                tracks.len() == 1,
                allow_private,
            )
            .await?
        } else {
            download_buffered_track(
                &client,
                &jobs,
                &key,
                &mut cancelled,
                &headers,
                &mut key_cache,
                track,
                &part_path,
                &mut total_downloaded_bytes,
                &mut completed_segments,
                allow_private,
            )
            .await?
        };

        if is_single_streaming {
            let seg_len = result.segments.first().map(|s| s.length).unwrap_or(0);
            total_downloaded_bytes = total_downloaded_bytes.saturating_add(seg_len);
            completed_segments = completed_segments.saturating_add(1);
            update_job_progress(&jobs, &key, total_downloaded_bytes, completed_segments).await;
        }

        track_results.push(result);
    }

    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }

    // Write local playlists / MPD to `.part` files before renaming anything.
    match &manifest {
        LocalManifestSpec::Hls { playlist_index } => {
            if tracks.len() == 1 {
                let playlist = render_media_playlist(
                    tracks[0].asset_index,
                    &tracks[0].media_type,
                    track_results[0].init_range,
                    &track_results[0].segments,
                );
                write_part_text(
                    &directory,
                    *playlist_index,
                    &playlist,
                    part_files,
                    &cancelled,
                )
                .await?;
            } else {
                for (track, result) in tracks.iter().zip(track_results.iter()) {
                    let pl_idx = track
                        .playlist_index
                        .ok_or_else(|| "missing track playlistIndex".to_string())?;
                    let playlist = render_media_playlist(
                        track.asset_index,
                        &track.media_type,
                        result.init_range,
                        &result.segments,
                    );
                    write_part_text(&directory, pl_idx, &playlist, part_files, &cancelled).await?;
                }
                let master = render_master_playlist(&tracks)?;
                write_part_text(
                    &directory,
                    *playlist_index,
                    &master,
                    part_files,
                    &cancelled,
                )
                .await?;
            }
        }
        LocalManifestSpec::Dash {
            playlist_index,
            mpd_xml,
        } => {
            write_part_text(
                &directory,
                *playlist_index,
                mpd_xml,
                part_files,
                &cancelled,
            )
            .await?;
        }
    }

    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }

    // Atomically move all `.part` files into their final indices, tracking committed
    // paths so any partial failure cleans up cleanly.
    for (part_path, final_path) in part_files.iter() {
        tokio::fs::rename(part_path, final_path)
            .await
            .map_err(|e| format!("finish download: {e}"))?;
        committed_finals.push(final_path.clone());
    }

    let mut jobs = jobs.lock().await;
    if let Some(job) = jobs.get_mut(&key) {
        job.status.downloaded_bytes = total_downloaded_bytes;
        job.status.total_bytes = Some(total_downloaded_bytes);
        job.status.completed_segments = Some(completed_segments);
        job.status.state = DownloadState::Complete;
    }
    Ok(())
}

async fn write_part_text(
    directory: &std::path::Path,
    index: u32,
    content: &str,
    part_files: &mut Vec<(PathBuf, PathBuf)>,
    cancelled: &watch::Receiver<bool>,
) -> Result<(), String> {
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }
    let part_path = directory.join(format!("{index}.part"));
    let final_path = directory.join(index.to_string());
    part_files.push((part_path.clone(), final_path));

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("create local playlist: {e}"))?;
    file.write_all(content.as_bytes())
        .await
        .map_err(|e| format!("write local playlist: {e}"))?;
    file.sync_data()
        .await
        .map_err(|e| format!("sync local playlist: {e}"))?;
    Ok(())
}

async fn update_job_progress(
    jobs: &Arc<Mutex<HashMap<DownloadKey, DownloadJob>>>,
    key: &DownloadKey,
    downloaded_bytes: u64,
    completed_segments: u32,
) {
    let mut guard = jobs.lock().await;
    if let Some(job) = guard.get_mut(key) {
        job.status.downloaded_bytes = downloaded_bytes;
        job.status.completed_segments = Some(completed_segments);
    }
}

fn build_segment_request(
    client: &reqwest::Client,
    url: reqwest::Url,
    headers: &HashMap<String, String>,
    send_headers: bool,
    range: Option<(u64, u64)>,
) -> reqwest::RequestBuilder {
    let mut request = client.get(url);
    if send_headers {
        for (name, value) in headers {
            let lower = name.to_ascii_lowercase();
            if STRIPPED_FETCH_HEADERS.contains(&lower.as_str()) {
                continue;
            }
            if range.is_some() && lower == "range" {
                continue;
            }
            request = request.header(name, value);
        }
    }
    if let Some((start, length)) = range {
        let end = start + length - 1;
        request = request.header(reqwest::header::RANGE, format!("bytes={start}-{end}"));
    }
    request
}

/// Follow up to `MAX_SEGMENT_REDIRECTS` 3xx redirects manually so we can validate
/// every hop against SSRF rules AND strip custom headers whenever a redirect
/// leaves the initial request's registrable site.
async fn send_segment_following_redirects(
    client: &reqwest::Client,
    initial_raw_url: &str,
    headers: &HashMap<String, String>,
    initial_send_headers: bool,
    range: Option<(u64, u64)>,
    cancelled: &mut watch::Receiver<bool>,
    allow_private: bool,
) -> Result<reqwest::Response, String> {
    let initial_url = validate_target_url(initial_raw_url, allow_private)?;
    let mut current_url = initial_url.clone();
    let mut send_headers = initial_send_headers;

    for hop in 0..=MAX_SEGMENT_REDIRECTS {
        let request = build_segment_request(client, current_url.clone(), headers, send_headers, range);
        let response = tokio::select! {
            res = request.send() => res.map_err(|e| format!("download failed: {e}"))?,
            _ = cancelled.changed() => return Err("download cancelled".to_string()),
        };
        if response.status().is_redirection() {
            if hop >= MAX_SEGMENT_REDIRECTS {
                return Err("too many redirects while downloading segment".to_string());
            }
            let Some(location) = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            else {
                return Ok(response);
            };
            let next_raw = current_url
                .join(location)
                .map_err(|e| format!("invalid redirect url: {e}"))?;
            let next_url = validate_target_url(next_raw.as_str(), allow_private)?;
            let is_https_downgrade =
                initial_url.scheme() == "https" && next_url.scheme() == "http";
            if send_headers && (is_https_downgrade || !is_same_site_url(&next_url, &initial_url)) {
                send_headers = false;
            }
            current_url = next_url;
            continue;
        }
        return Ok(response);
    }
    unreachable!()
}

fn check_segment_status(status: reqwest::StatusCode, range: Option<(u64, u64)>) -> Result<(), String> {
    // Check non-2xx errors first so transient 5xx/429/408 on byte-range requests
    // still surface as retryable HTTP errors instead of "expected 206".
    if !status.is_success() {
        return Err(format!("download returned HTTP {status}"));
    }
    if range.is_some() && status != reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(format!(
            "byte-range request returned HTTP {status} (expected 206 Partial Content)"
        ));
    }
    Ok(())
}

fn is_transient_segment_error(msg: &str) -> bool {
    if msg.contains("download cancelled")
        || msg.contains("invalid url")
        || msg.contains("private targets")
        || msg.contains("exceeds limit")
        || msg.contains("AES-128")
        || msg.contains("expected 206")
        || msg.contains("media segment is empty")
        || msg.contains("byte-range length mismatch")
        || msg.contains("HTTP 401")
        || msg.contains("HTTP 403")
        || msg.contains("HTTP 404")
        || msg.contains("HTTP 410")
    {
        return false;
    }
    msg.contains("HTTP 5")
        || msg.contains("HTTP 429")
        || msg.contains("HTTP 408")
        || msg.contains("download failed:")
        || msg.contains("read download:")
        || msg.contains("truncated")
}

async fn sleep_or_cancel(
    duration: Duration,
    cancelled: &mut watch::Receiver<bool>,
) -> Result<(), String> {
    tokio::select! {
        _ = tokio::time::sleep(duration) => Ok(()),
        _ = cancelled.changed() => Err("download cancelled".to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn download_single_streaming_segment(
    client: &reqwest::Client,
    jobs: &Arc<Mutex<HashMap<DownloadKey, DownloadJob>>>,
    key: &DownloadKey,
    cancelled: &mut watch::Receiver<bool>,
    headers: &HashMap<String, String>,
    item: &SegmentDownloadItem,
    part_path: &std::path::Path,
    base_downloaded_bytes: u64,
    completed_segments: u32,
    report_exact_total: bool,
    allow_private: bool,
) -> Result<TrackDownloadResult, String> {
    let range = item.range_start.zip(item.range_length);
    for attempt in 1..=MAX_SEGMENT_ATTEMPTS {
        let result = stream_segment_once(
            client,
            jobs,
            key,
            cancelled,
            headers,
            item,
            range,
            part_path,
            base_downloaded_bytes,
            completed_segments,
            report_exact_total,
            allow_private,
        )
        .await;
        match result {
            Ok(written) => {
                if written == 0 {
                    return Err("media segment is empty".to_string());
                }
                return Ok(TrackDownloadResult {
                    init_range: None,
                    segments: vec![RecordedSegment {
                        offset: 0,
                        length: written,
                        duration: item.duration,
                        discontinuity: item.discontinuity,
                    }],
                });
            }
            Err(err) => {
                if *cancelled.borrow()
                    || attempt >= MAX_SEGMENT_ATTEMPTS
                    || !is_transient_segment_error(&err)
                {
                    return Err(err);
                }
                sleep_or_cancel(Duration::from_millis(400 * attempt as u64), cancelled).await?;
            }
        }
    }
    unreachable!()
}

#[allow(clippy::too_many_arguments)]
async fn stream_segment_once(
    client: &reqwest::Client,
    jobs: &Arc<Mutex<HashMap<DownloadKey, DownloadJob>>>,
    key: &DownloadKey,
    cancelled: &mut watch::Receiver<bool>,
    headers: &HashMap<String, String>,
    item: &SegmentDownloadItem,
    range: Option<(u64, u64)>,
    part_path: &std::path::Path,
    base_downloaded_bytes: u64,
    completed_segments: u32,
    report_exact_total: bool,
    allow_private: bool,
) -> Result<u64, String> {
    let mut response = send_segment_following_redirects(
        client,
        &item.url,
        headers,
        item.send_headers,
        range,
        cancelled,
        allow_private,
    )
    .await?;
    check_segment_status(response.status(), range)?;
    let expected_bytes = response.content_length();
    if let Some((_, expected_range_len)) = range {
        if let Some(len) = expected_bytes {
            if len != expected_range_len {
                return Err(format!(
                    "byte-range length mismatch: expected {expected_range_len}, got {len}"
                ));
            }
        }
    }
    if report_exact_total {
        let mut guard = jobs.lock().await;
        if let Some(job) = guard.get_mut(key) {
            job.status.total_bytes = expected_bytes;
        }
    }
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }
    let mut file = tokio::fs::File::create(part_path)
        .await
        .map_err(|e| format!("create partial download: {e}"))?;
    let mut written: u64 = 0;
    loop {
        let chunk = tokio::select! {
            res = response.chunk() => res.map_err(|e| format!("read download: {e}"))?,
            _ = cancelled.changed() => return Err("download cancelled".to_string()),
        };
        let Some(chunk) = chunk else {
            break;
        };
        if let Some((_, expected_range_len)) = range {
            if written.saturating_add(chunk.len() as u64) > expected_range_len {
                return Err(format!(
                    "byte-range length mismatch: exceeded expected {expected_range_len} bytes"
                ));
            }
        }
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("write download: {e}"))?;
        written += chunk.len() as u64;
        update_job_progress(
            jobs,
            key,
            base_downloaded_bytes.saturating_add(written),
            completed_segments,
        )
        .await;
    }
    if *cancelled.borrow() {
        return Err("download cancelled".to_string());
    }
    if let Some((_, expected_range_len)) = range {
        if written != expected_range_len {
            return Err(format!(
                "download truncated: received {written} of {expected_range_len} bytes"
            ));
        }
    } else if let Some(expected) = expected_bytes {
        if written != expected {
            return Err(format!(
                "download truncated: received {written} of {expected} bytes"
            ));
        }
    }
    file.sync_data()
        .await
        .map_err(|e| format!("sync download: {e}"))?;
    Ok(written)
}

async fn resolve_aes_key(
    client: &reqwest::Client,
    headers: &HashMap<String, String>,
    key_cache: &mut HashMap<String, [u8; 16]>,
    key_url: &str,
    send_headers: bool,
    cancelled: &mut watch::Receiver<bool>,
    allow_private: bool,
) -> Result<[u8; 16], String> {
    if let Some(cached) = key_cache.get(key_url) {
        return Ok(*cached);
    }
    for attempt in 1..=MAX_SEGMENT_ATTEMPTS {
        let attempt_res: Result<[u8; 16], String> = async {
            let mut resp = send_segment_following_redirects(
                client,
                key_url,
                headers,
                send_headers,
                None,
                cancelled,
                allow_private,
            )
            .await?;
            if !resp.status().is_success() {
                return Err(format!("download returned HTTP {}", resp.status()));
            }
            let mut buf = Vec::with_capacity(16);
            while let Some(chunk) = tokio::select! {
                res = resp.chunk() => res.map_err(|e| format!("read download: {e}"))?,
                _ = cancelled.changed() => return Err("download cancelled".to_string()),
            } {
                if buf.len() + chunk.len() > MAX_KEY_BYTES {
                    return Err("AES-128 key response exceeds expected size".to_string());
                }
                buf.extend_from_slice(&chunk);
            }
            let key: [u8; 16] = buf
                .try_into()
                .map_err(|v: Vec<u8>| format!("AES-128 key must be 16 bytes, got {}", v.len()))?;
            Ok(key)
        }
        .await;

        match attempt_res {
            Ok(key) => {
                key_cache.insert(key_url.to_string(), key);
                return Ok(key);
            }
            Err(err) => {
                if *cancelled.borrow()
                    || attempt >= MAX_SEGMENT_ATTEMPTS
                    || !is_transient_segment_error(&err)
                {
                    return Err(err);
                }
                sleep_or_cancel(Duration::from_millis(400 * attempt as u64), cancelled).await?;
            }
        }
    }
    unreachable!()
}

async fn fetch_buffered_segment(
    client: reqwest::Client,
    headers: Arc<HashMap<String, String>>,
    item: SegmentDownloadItem,
    aes_key: Option<[u8; 16]>,
    mut cancelled: watch::Receiver<bool>,
    in_flight_bytes: Arc<AtomicU64>,
    allow_private: bool,
) -> Result<(Vec<u8>, u64), String> {
    let range = item.range_start.zip(item.range_length);
    for attempt in 1..=MAX_SEGMENT_ATTEMPTS {
        let mut counted_bytes: u64 = 0;
        let attempt_res: Result<Vec<u8>, String> = async {
            let mut resp = send_segment_following_redirects(
                &client,
                &item.url,
                &headers,
                item.send_headers,
                range,
                &mut cancelled,
                allow_private,
            )
            .await?;
            check_segment_status(resp.status(), range)?;
            let expected = resp.content_length();
            if let Some((_, expected_range_len)) = range {
                if let Some(len) = expected {
                    if len != expected_range_len {
                        return Err(format!(
                            "byte-range length mismatch: expected {expected_range_len}, got {len}"
                        ));
                    }
                }
            }
            if let Some(len) = expected {
                if len > MAX_BUFFERED_SEGMENT_BYTES as u64 {
                    return Err(format!(
                        "segment size {len} exceeds limit {MAX_BUFFERED_SEGMENT_BYTES}"
                    ));
                }
            }
            let mut buf = Vec::with_capacity(expected.unwrap_or(0).min(1024 * 1024) as usize);
            while let Some(chunk) = tokio::select! {
                res = resp.chunk() => res.map_err(|e| format!("read download: {e}"))?,
                _ = cancelled.changed() => return Err("download cancelled".to_string()),
            } {
                let next_len = buf.len() + chunk.len();
                if next_len > MAX_BUFFERED_SEGMENT_BYTES {
                    return Err(format!(
                        "segment size exceeds limit {MAX_BUFFERED_SEGMENT_BYTES}"
                    ));
                }
                if let Some((_, expected_range_len)) = range {
                    if next_len as u64 > expected_range_len {
                        return Err(format!(
                            "byte-range length mismatch: exceeded expected {expected_range_len} bytes"
                        ));
                    }
                }
                buf.extend_from_slice(&chunk);
                let delta = chunk.len() as u64;
                counted_bytes += delta;
                in_flight_bytes.fetch_add(delta, Ordering::Relaxed);
            }
            if let Some((_, expected_range_len)) = range {
                if buf.len() as u64 != expected_range_len {
                    return Err(format!(
                        "download truncated: received {} of {expected_range_len} bytes",
                        buf.len()
                    ));
                }
            } else if let Some(expected_len) = expected {
                if buf.len() as u64 != expected_len {
                    return Err(format!(
                        "download truncated: received {} of {expected_len} bytes",
                        buf.len()
                    ));
                }
            }
            if let Some(key_bytes) = aes_key {
                let iv = item
                    .key_iv
                    .ok_or_else(|| "encrypted segment is missing IV".to_string())?;
                return tokio::task::spawn_blocking(move || decrypt_cbc_pkcs7(&key_bytes, &iv, &buf))
                    .await
                    .map_err(|e| format!("AES-128 decrypt task failed: {e}"))?;
            }
            Ok(buf)
        }
        .await;

        match attempt_res {
            Ok(bytes) => return Ok((bytes, counted_bytes)),
            Err(err) => {
                if counted_bytes > 0 {
                    in_flight_bytes.fetch_sub(counted_bytes, Ordering::Relaxed);
                }
                if *cancelled.borrow()
                    || attempt >= MAX_SEGMENT_ATTEMPTS
                    || !is_transient_segment_error(&err)
                {
                    return Err(err);
                }
                sleep_or_cancel(Duration::from_millis(400 * attempt as u64), &mut cancelled)
                    .await?;
            }
        }
    }
    unreachable!()
}

#[allow(clippy::too_many_arguments)]
async fn download_buffered_track(
    client: &reqwest::Client,
    jobs: &Arc<Mutex<HashMap<DownloadKey, DownloadJob>>>,
    key: &DownloadKey,
    cancelled: &mut watch::Receiver<bool>,
    headers: &Arc<HashMap<String, String>>,
    key_cache: &mut HashMap<String, [u8; 16]>,
    track: &SegmentTrackPlan,
    part_path: &std::path::Path,
    total_downloaded_bytes: &mut u64,
    completed_segments: &mut u32,
    allow_private: bool,
) -> Result<TrackDownloadResult, String> {
    let mut file = tokio::fs::File::create(part_path)
        .await
        .map_err(|e| format!("create partial download: {e}"))?;
    let mut offset: u64 = 0;
    let in_flight_bytes = Arc::new(AtomicU64::new(0));

    let mut init_range = None;
    if let Some(init) = &track.init_segment {
        let aes_key = match &init.key_url {
            Some(url) => Some(
                resolve_aes_key(
                    client,
                    headers,
                    key_cache,
                    url,
                    init.key_send_headers,
                    cancelled,
                    allow_private,
                )
                .await?,
            ),
            None => None,
        };
        let (bytes, counted) = fetch_buffered_segment(
            client.clone(),
            headers.clone(),
            init.clone(),
            aes_key,
            cancelled.clone(),
            in_flight_bytes.clone(),
            allow_private,
        )
        .await?;
        in_flight_bytes.fetch_sub(counted, Ordering::Relaxed);
        if *cancelled.borrow() {
            return Err("download cancelled".to_string());
        }
        if bytes.is_empty() {
            return Err("media segment is empty".to_string());
        }
        file.write_all(&bytes)
            .await
            .map_err(|e| format!("write download: {e}"))?;
        let len = bytes.len() as u64;
        init_range = Some((offset, len));
        offset += len;
        *total_downloaded_bytes = total_downloaded_bytes.saturating_add(len);
        *completed_segments = completed_segments.saturating_add(1);
        update_job_progress(jobs, key, *total_downloaded_bytes, *completed_segments).await;
    }

    let mut recorded: Vec<RecordedSegment> = Vec::with_capacity(track.segments.len());
    let mut next_spawn: usize = 0;
    let mut next_write: usize = 0;
    let mut ready: BTreeMap<usize, (Vec<u8>, u64)> = BTreeMap::new();
    let mut buffered_bytes: usize = 0;
    let mut join_set: tokio::task::JoinSet<(usize, Result<(Vec<u8>, u64), String>)> =
        tokio::task::JoinSet::new();
    let mut progress_tick = tokio::time::interval(Duration::from_millis(250));
    progress_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    while next_write < track.segments.len() {
        while next_spawn < track.segments.len()
            && join_set.len() < SEGMENT_CONCURRENCY
            && (next_spawn - next_write) < MAX_INFLIGHT_WINDOW
            && (buffered_bytes < MAX_BUFFERED_WINDOW_BYTES || join_set.is_empty())
        {
            let seg = &track.segments[next_spawn];
            let aes_key = match &seg.key_url {
                Some(url) => Some(
                    resolve_aes_key(
                        client,
                        headers,
                        key_cache,
                        url,
                        seg.key_send_headers,
                        cancelled,
                        allow_private,
                    )
                    .await?,
                ),
                None => None,
            };
            let idx = next_spawn;
            let client_c = client.clone();
            let headers_c = headers.clone();
            let seg_c = seg.clone();
            let cancel_c = cancelled.clone();
            let inflight_c = in_flight_bytes.clone();
            join_set.spawn(async move {
                (
                    idx,
                    fetch_buffered_segment(
                        client_c,
                        headers_c,
                        seg_c,
                        aes_key,
                        cancel_c,
                        inflight_c,
                        allow_private,
                    )
                    .await,
                )
            });
            next_spawn += 1;
        }

        let joined = tokio::select! {
            _ = cancelled.changed() => {
                join_set.abort_all();
                return Err("download cancelled".to_string());
            }
            _ = progress_tick.tick() => {
                let live_bytes = total_downloaded_bytes
                    .saturating_add(in_flight_bytes.load(Ordering::Relaxed));
                update_job_progress(jobs, key, live_bytes, *completed_segments).await;
                continue;
            }
            next = join_set.join_next() => next,
        };

        let Some(res) = joined else {
            return Err("segment download worker pool ended unexpectedly".to_string());
        };
        let (idx, segment_res) = res.map_err(|e| format!("segment worker failed: {e}"))?;
        let (data, counted) = match segment_res {
            Ok(pair) => pair,
            Err(err) => {
                join_set.abort_all();
                return Err(err);
            }
        };
        buffered_bytes = buffered_bytes.saturating_add(data.len());
        ready.insert(idx, (data, counted));

        while let Some((mut bytes, counted)) = ready.remove(&next_write) {
            buffered_bytes = buffered_bytes.saturating_sub(bytes.len());
            in_flight_bytes.fetch_sub(counted, Ordering::Relaxed);
            if *cancelled.borrow() {
                join_set.abort_all();
                return Err("download cancelled".to_string());
            }
            if bytes.is_empty() {
                if track.kind == SegmentTrackKind::Subtitle {
                    bytes = b"WEBVTT\n\n".to_vec();
                } else {
                    join_set.abort_all();
                    return Err("media segment is empty".to_string());
                }
            }
            file.write_all(&bytes)
                .await
                .map_err(|e| format!("write download: {e}"))?;
            let len = bytes.len() as u64;
            let seg = &track.segments[next_write];
            recorded.push(RecordedSegment {
                offset,
                length: len,
                duration: seg.duration,
                discontinuity: seg.discontinuity,
            });
            offset += len;
            *total_downloaded_bytes = total_downloaded_bytes.saturating_add(len);
            *completed_segments = completed_segments.saturating_add(1);
            let live_bytes = total_downloaded_bytes
                .saturating_add(in_flight_bytes.load(Ordering::Relaxed));
            update_job_progress(jobs, key, live_bytes, *completed_segments).await;
            next_write += 1;
        }
    }

    file.sync_data()
        .await
        .map_err(|e| format!("sync download: {e}"))?;

    Ok(TrackDownloadResult {
        init_range,
        segments: recorded,
    })
}

fn encode_type_query(media_type: &str) -> String {
    url::form_urlencoded::byte_serialize(media_type.as_bytes()).collect()
}

fn sanitize_hls_attr(value: &str) -> String {
    value
        .chars()
        .filter(|&c| c != '\r' && c != '\n')
        .map(|c| if c == '"' { '\'' } else { c })
        .collect()
}

fn deduplicate_hls_name(raw: &str, used: &mut HashSet<String>) -> String {
    let base = sanitize_hls_attr(raw);
    if used.insert(base.clone()) {
        return base;
    }
    for n in 2..=100 {
        let candidate = format!("{base} ({n})");
        if used.insert(candidate.clone()) {
            return candidate;
        }
    }
    base
}

fn render_media_playlist(
    asset_index: u32,
    media_type: &str,
    init_range: Option<(u64, u64)>,
    segments: &[RecordedSegment],
) -> String {
    let encoded_mime = encode_type_query(media_type);
    let uri = format!("{asset_index}?type={encoded_mime}");
    let version = if init_range.is_some() { 7 } else { 4 };
    let max_duration = segments
        .iter()
        .map(|s| {
            if s.duration.is_finite() && s.duration > 0.0 {
                s.duration
            } else {
                1.0
            }
        })
        .fold(1.0_f64, f64::max);
    let target_duration = max_duration.ceil().max(1.0) as u64;

    let mut out = String::new();
    out.push_str("#EXTM3U\n");
    out.push_str(&format!("#EXT-X-VERSION:{version}\n"));
    out.push_str(&format!("#EXT-X-TARGETDURATION:{target_duration}\n"));
    out.push_str("#EXT-X-MEDIA-SEQUENCE:0\n");
    out.push_str("#EXT-X-PLAYLIST-TYPE:VOD\n");
    if let Some((offset, length)) = init_range {
        out.push_str(&format!(
            "#EXT-X-MAP:URI=\"{uri}\",BYTERANGE=\"{length}@{offset}\"\n"
        ));
    }
    for seg in segments {
        if seg.discontinuity {
            out.push_str("#EXT-X-DISCONTINUITY\n");
        }
        let dur = if seg.duration.is_finite() && seg.duration > 0.0 {
            seg.duration
        } else {
            1.0
        };
        out.push_str(&format!("#EXTINF:{dur:.6},\n"));
        out.push_str(&format!("#EXT-X-BYTERANGE:{}@{}\n", seg.length, seg.offset));
        out.push_str(&uri);
        out.push('\n');
    }
    out.push_str("#EXT-X-ENDLIST\n");
    out
}

fn render_master_playlist(tracks: &[SegmentTrackPlan]) -> Result<String, String> {
    let playlist_mime = encode_type_query("application/vnd.apple.mpegurl");
    let video = tracks
        .iter()
        .find(|t| t.kind == SegmentTrackKind::Video)
        .ok_or_else(|| "HLS master playlist requires a video track".to_string())?;
    let video_pl = video
        .playlist_index
        .ok_or_else(|| "video track missing playlistIndex".to_string())?;

    let audio_tracks: Vec<&SegmentTrackPlan> = tracks
        .iter()
        .filter(|t| t.kind == SegmentTrackKind::Audio)
        .collect();
    let subtitle_tracks: Vec<&SegmentTrackPlan> = tracks
        .iter()
        .filter(|t| t.kind == SegmentTrackKind::Subtitle)
        .collect();

    let mut out = String::new();
    out.push_str("#EXTM3U\n");
    out.push_str("#EXT-X-VERSION:7\n");

    let default_audio_idx = audio_tracks.iter().position(|a| a.is_default).unwrap_or(0);
    let mut used_audio_names = HashSet::new();
    for (idx, audio) in audio_tracks.iter().enumerate() {
        let pl_idx = audio
            .playlist_index
            .ok_or_else(|| "audio track missing playlistIndex".to_string())?;
        let name = deduplicate_hls_name(audio.name.as_deref().unwrap_or("Audio"), &mut used_audio_names);
        let is_default = if idx == default_audio_idx { "YES" } else { "NO" };
        let autoselect = if audio.autoselect || is_default == "YES" {
            "YES"
        } else {
            "NO"
        };
        out.push_str(&format!(
            "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"{name}\""
        ));
        if let Some(lang) = audio.language.as_deref().filter(|l| !l.is_empty()) {
            out.push_str(&format!(",LANGUAGE=\"{}\"", sanitize_hls_attr(lang)));
        }
        out.push_str(&format!(
            ",DEFAULT={is_default},AUTOSELECT={autoselect},URI=\"{pl_idx}?type={playlist_mime}\"\n"
        ));
    }

    let mut used_sub_names = HashSet::new();
    let mut has_default_sub = false;
    for (idx, sub) in subtitle_tracks.iter().enumerate() {
        let pl_idx = sub
            .playlist_index
            .ok_or_else(|| "subtitle track missing playlistIndex".to_string())?;
        let default_name = format!("Subtitle {}", idx + 1);
        let name = deduplicate_hls_name(sub.name.as_deref().unwrap_or(&default_name), &mut used_sub_names);
        let is_default = if sub.is_default && !has_default_sub {
            has_default_sub = true;
            "YES"
        } else {
            "NO"
        };
        let autoselect = if sub.autoselect || is_default == "YES" {
            "YES"
        } else {
            "NO"
        };
        out.push_str(&format!(
            "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"{name}\""
        ));
        if let Some(lang) = sub.language.as_deref().filter(|l| !l.is_empty()) {
            out.push_str(&format!(",LANGUAGE=\"{}\"", sanitize_hls_attr(lang)));
        }
        out.push_str(&format!(
            ",DEFAULT={is_default},AUTOSELECT={autoselect},URI=\"{pl_idx}?type={playlist_mime}\"\n"
        ));
    }

    let bandwidth = video.bandwidth.unwrap_or(1_000_000).max(1);
    out.push_str(&format!("#EXT-X-STREAM-INF:BANDWIDTH={bandwidth}"));
    if let Some(res) = video
        .resolution
        .as_deref()
        .filter(|r| is_valid_resolution(r))
    {
        out.push_str(&format!(",RESOLUTION={res}"));
    }
    if let Some(codecs) = video.codecs.as_deref().filter(|c| !c.is_empty()) {
        out.push_str(&format!(",CODECS=\"{}\"", sanitize_hls_attr(codecs)));
    }
    if !audio_tracks.is_empty() {
        out.push_str(",AUDIO=\"audio\"");
    }
    if !subtitle_tracks.is_empty() {
        out.push_str(",SUBTITLES=\"subs\"");
    }
    out.push('\n');
    out.push_str(&format!("{video_pl}?type={playlist_mime}\n"));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_segment(url: &str) -> SegmentDownloadItem {
        SegmentDownloadItem {
            url: url.to_string(),
            range_start: None,
            range_length: None,
            duration: 4.5,
            discontinuity: false,
            key_url: None,
            key_iv: None,
            key_send_headers: false,
            send_headers: true,
        }
    }

    #[test]
    fn renders_muxed_ts_and_fmp4_media_playlists_with_relative_byteranges() {
        let ts = render_media_playlist(
            0,
            "video/mp2t",
            None,
            &[
                RecordedSegment {
                    offset: 0,
                    length: 1000,
                    duration: 4.2,
                    discontinuity: false,
                },
                RecordedSegment {
                    offset: 1000,
                    length: 1200,
                    duration: 5.1,
                    discontinuity: true,
                },
            ],
        );
        assert!(ts.contains("#EXT-X-VERSION:4\n"));
        assert!(ts.contains("#EXT-X-TARGETDURATION:6\n"));
        assert!(!ts.contains("#EXT-X-MAP:"));
        assert!(ts.contains("#EXT-X-BYTERANGE:1000@0\n0?type=video%2Fmp2t\n"));
        assert!(ts.contains("#EXT-X-DISCONTINUITY\n#EXTINF:5.100000,\n#EXT-X-BYTERANGE:1200@1000\n0?type=video%2Fmp2t\n"));
        assert!(ts.ends_with("#EXT-X-ENDLIST\n"));

        let fmp4 = render_media_playlist(
            0,
            "video/mp4",
            Some((0, 742)),
            &[RecordedSegment {
                offset: 742,
                length: 5000,
                duration: 2.0,
                discontinuity: false,
            }],
        );
        assert!(fmp4.contains("#EXT-X-VERSION:7\n"));
        assert!(fmp4.contains("#EXT-X-MAP:URI=\"0?type=video%2Fmp4\",BYTERANGE=\"742@0\"\n"));
        assert!(fmp4.contains("#EXT-X-BYTERANGE:5000@742\n0?type=video%2Fmp4\n"));
    }

    #[test]
    fn renders_master_playlist_with_audio_subtitles_and_deduped_names() {
        let tracks = vec![
            SegmentTrackPlan {
                kind: SegmentTrackKind::Video,
                asset_index: 0,
                playlist_index: Some(4),
                media_type: "video/mp4".to_string(),
                init_segment: None,
                segments: vec![sample_segment("https://cdn.example/v1.m4s")],
                name: None,
                language: None,
                is_default: true,
                autoselect: true,
                bandwidth: Some(2_500_000),
                resolution: Some("1920x1080".to_string()),
                codecs: Some("avc1.640028,mp4a.40.2".to_string()),
            },
            SegmentTrackPlan {
                kind: SegmentTrackKind::Audio,
                asset_index: 1,
                playlist_index: Some(5),
                media_type: "audio/mp4".to_string(),
                init_segment: None,
                segments: vec![sample_segment("https://cdn.example/a1.m4s")],
                name: Some("Japanese".to_string()),
                language: Some("ja".to_string()),
                is_default: true,
                autoselect: true,
                bandwidth: None,
                resolution: None,
                codecs: None,
            },
            SegmentTrackPlan {
                kind: SegmentTrackKind::Subtitle,
                asset_index: 2,
                playlist_index: Some(6),
                media_type: "text/vtt".to_string(),
                init_segment: None,
                segments: vec![sample_segment("https://cdn.example/s1.vtt")],
                name: Some("English \"CC\"\n".to_string()),
                language: Some("en".to_string()),
                is_default: false,
                autoselect: true,
                bandwidth: None,
                resolution: None,
                codecs: None,
            },
            SegmentTrackPlan {
                kind: SegmentTrackKind::Subtitle,
                asset_index: 3,
                playlist_index: Some(7),
                media_type: "text/vtt".to_string(),
                init_segment: None,
                segments: vec![sample_segment("https://cdn.example/s2.vtt")],
                name: Some("English \"CC\"\n".to_string()),
                language: Some("en".to_string()),
                is_default: false,
                autoselect: false,
                bandwidth: None,
                resolution: None,
                codecs: None,
            },
        ];

        let master = render_master_playlist(&tracks).unwrap();
        assert!(master.contains(
            "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"Japanese\",LANGUAGE=\"ja\",DEFAULT=YES,AUTOSELECT=YES,URI=\"5?type=application%2Fvnd.apple.mpegurl\"\n"
        ));
        assert!(master.contains(
            "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"English 'CC'\",LANGUAGE=\"en\",DEFAULT=NO,AUTOSELECT=YES,URI=\"6?type=application%2Fvnd.apple.mpegurl\"\n"
        ));
        assert!(master.contains(
            "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"English 'CC' (2)\",LANGUAGE=\"en\",DEFAULT=NO,AUTOSELECT=NO,URI=\"7?type=application%2Fvnd.apple.mpegurl\"\n"
        ));
        assert!(master.contains(
            "#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,CODECS=\"avc1.640028,mp4a.40.2\",AUDIO=\"audio\",SUBTITLES=\"subs\"\n4?type=application%2Fvnd.apple.mpegurl\n"
        ));
    }

    #[test]
    fn validates_segment_plan_rejecting_private_urls_resolution_injection_and_collisions() {
        let valid_track = SegmentTrackPlan {
            kind: SegmentTrackKind::Video,
            asset_index: 0,
            playlist_index: None,
            media_type: "video/mp2t".to_string(),
            init_segment: None,
            segments: vec![sample_segment("https://cdn.example/seg0.ts")],
            name: None,
            language: None,
            is_default: true,
            autoselect: true,
            bandwidth: None,
            resolution: Some("1920x1080".to_string()),
            codecs: None,
        };
        assert_eq!(
            validate_segment_plan(
                &[valid_track.clone()],
                &LocalManifestSpec::Hls { playlist_index: 1 }
            )
            .unwrap(),
            1
        );

        // Unquoted RESOLUTION attribute injection rejected
        let mut injected_res = valid_track.clone();
        injected_res.resolution = Some("1920x1080,AUDIO=evil".to_string());
        assert!(validate_segment_plan(
            &[injected_res],
            &LocalManifestSpec::Hls { playlist_index: 1 }
        )
        .is_err());

        // Collision between asset_index 0 and playlist_index 0
        assert!(validate_segment_plan(
            &[valid_track.clone()],
            &LocalManifestSpec::Hls { playlist_index: 0 }
        )
        .is_err());

        // Private loopback URL rejected
        let mut private_track = valid_track.clone();
        private_track.segments[0].url = "http://127.0.0.1/secret.ts".to_string();
        assert!(validate_segment_plan(
            &[private_track],
            &LocalManifestSpec::Hls { playlist_index: 1 }
        )
        .is_err());

        // Disallowed MIME type rejected
        let mut html_track = valid_track;
        html_track.media_type = "text/html".to_string();
        assert!(validate_segment_plan(
            &[html_track],
            &LocalManifestSpec::Hls { playlist_index: 1 }
        )
        .is_err());

        // Byte-range status check strictly requires 206 Partial Content for 2xx,
        // while keeping transient 502/429 errors retryable.
        let ok_err = check_segment_status(reqwest::StatusCode::OK, Some((0, 100))).unwrap_err();
        assert!(!is_transient_segment_error(&ok_err));
        let bad_gw_err =
            check_segment_status(reqwest::StatusCode::BAD_GATEWAY, Some((0, 100))).unwrap_err();
        assert!(is_transient_segment_error(&bad_gw_err));
        assert!(check_segment_status(reqwest::StatusCode::PARTIAL_CONTENT, Some((0, 100))).is_ok());
    }

    #[tokio::test]
    async fn downloads_encrypted_segments_with_retry_and_serves_byteranges_offline() {
        use std::sync::atomic::AtomicUsize;

        // NIST SP 800-38A F.2.2 block 1 with IV tweaked so decrypted plaintext ends in 0x01 (valid PKCS#7).
        let aes_key: [u8; 16] = [
            0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6, 0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf,
            0x4f, 0x3c,
        ];
        let mut aes_iv: [u8; 16] = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d,
            0x0e, 0x0f,
        ];
        aes_iv[15] ^= 0x2a ^ 0x01;
        let seg1_ciphertext: [u8; 16] = [
            0x76, 0x49, 0xab, 0xac, 0x81, 0x19, 0xb2, 0x46, 0xce, 0xe9, 0x8e, 0x9b, 0x12, 0xe9,
            0x19, 0x7d,
        ];
        let seg1_expected_plain: [u8; 15] = [
            0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96, 0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93,
            0x17,
        ];

        let init_bytes = b"INIT-FTYP-MOOV".to_vec();
        let seg0_bytes = b"SEGMENT-ZERO-DATA".to_vec();

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let seg0_attempts = Arc::new(AtomicUsize::new(0));
        let seg0_attempts_srv = seg0_attempts.clone();
        let init_srv = init_bytes.clone();
        let seg0_srv = seg0_bytes.clone();

        let server_thread = std::thread::spawn(move || {
            for _ in 0..5 {
                let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) else {
                    break;
                };
                let referer = req
                    .headers()
                    .iter()
                    .find(|h| h.field.equiv("Referer"))
                    .map(|h| h.value.as_str().to_string());
                match req.url() {
                    "/init.mp4" => {
                        assert_eq!(referer.as_deref(), Some("https://source.example/"));
                        let _ = req.respond(tiny_http::Response::from_data(init_srv.clone()));
                    }
                    "/key.bin" => {
                        assert_eq!(referer.as_deref(), Some("https://source.example/"));
                        let _ = req.respond(tiny_http::Response::from_data(aes_key.to_vec()));
                    }
                    "/seg0.m4s" => {
                        let attempt = seg0_attempts_srv.fetch_add(1, Ordering::SeqCst);
                        if attempt == 0 {
                            let _ = req.respond(tiny_http::Response::empty(502));
                        } else {
                            let _ = req.respond(tiny_http::Response::from_data(seg0_srv.clone()));
                        }
                    }
                    "/seg1.m4s" => {
                        assert!(referer.is_none(), "cross-site segment must not receive Referer");
                        let _ = req.respond(tiny_http::Response::from_data(seg1_ciphertext.to_vec()));
                    }
                    other => panic!("unexpected URL: {other}"),
                }
            }
        });

        let root = std::env::temp_dir().join(format!(
            "woyomi-seg-e2e-{}",
            crate::generate_proxy_token().unwrap()
        ));
        let file_id = "e2e-hls-1".to_string();
        let directory = root.join(&file_id);
        let jobs = Arc::new(Mutex::new(HashMap::new()));
        let key: DownloadKey = (file_id.clone(), 0);
        let (cancel_tx, cancel_rx) = watch::channel(false);
        jobs.lock().await.insert(
            key.clone(),
            DownloadJob {
                status: DownloadAssetStatus {
                    state: DownloadState::Downloading,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    content_type: Some("application/vnd.apple.mpegurl".to_string()),
                    error: None,
                    completed_segments: Some(0),
                    total_segments: Some(3),
                },
                cancel: cancel_tx,
            },
        );

        let base = format!("http://127.0.0.1:{port}");
        let tracks = vec![SegmentTrackPlan {
            kind: SegmentTrackKind::Video,
            asset_index: 0,
            playlist_index: None,
            media_type: "video/mp4".to_string(),
            init_segment: Some(SegmentDownloadItem {
                url: format!("{base}/init.mp4"),
                range_start: None,
                range_length: None,
                duration: 0.0,
                discontinuity: false,
                key_url: None,
                key_iv: None,
                key_send_headers: false,
                send_headers: true,
            }),
            segments: vec![
                SegmentDownloadItem {
                    url: format!("{base}/seg0.m4s"),
                    range_start: None,
                    range_length: None,
                    duration: 4.0,
                    discontinuity: false,
                    key_url: None,
                    key_iv: None,
                    key_send_headers: false,
                    send_headers: true,
                },
                SegmentDownloadItem {
                    url: format!("{base}/seg1.m4s"),
                    range_start: None,
                    range_length: None,
                    duration: 5.0,
                    discontinuity: true,
                    key_url: Some(format!("{base}/key.bin")),
                    key_iv: Some(aes_iv),
                    key_send_headers: true,
                    send_headers: false,
                },
            ],
            name: None,
            language: None,
            is_default: true,
            autoselect: true,
            bandwidth: Some(1_000_000),
            resolution: Some("1280x720".to_string()),
            codecs: None,
        }];

        let mut custom_headers = HashMap::new();
        custom_headers.insert("Referer".to_string(), "https://source.example/".to_string());

        let mut part_files = Vec::new();
        let mut committed_finals = Vec::new();
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        run_segment_download(
            client.clone(),
            jobs.clone(),
            key.clone(),
            cancel_rx,
            Arc::new(custom_headers),
            tracks,
            LocalManifestSpec::Hls { playlist_index: 1 },
            directory.clone(),
            &mut part_files,
            &mut committed_finals,
            true,
        )
        .await
        .unwrap();
        let _ = server_thread.join();

        assert_eq!(seg0_attempts.load(Ordering::SeqCst), 2);
        let final_status = jobs.lock().await.get(&key).unwrap().status.clone();
        assert!(final_status.state == DownloadState::Complete);
        assert_eq!(final_status.completed_segments, Some(3));

        let media_bytes = tokio::fs::read(directory.join("0")).await.unwrap();
        let mut expected_concat = Vec::new();
        expected_concat.extend_from_slice(&init_bytes);
        expected_concat.extend_from_slice(&seg0_bytes);
        expected_concat.extend_from_slice(&seg1_expected_plain);
        assert_eq!(media_bytes, expected_concat);
        assert!(!directory.join("0.part").exists());
        assert!(!directory.join("1.part").exists());

        let playlist = tokio::fs::read_to_string(directory.join("1")).await.unwrap();
        let init_len = init_bytes.len();
        let seg0_len = seg0_bytes.len();
        let seg1_len = seg1_expected_plain.len();
        assert!(playlist.contains(&format!(
            "#EXT-X-MAP:URI=\"0?type=video%2Fmp4\",BYTERANGE=\"{init_len}@0\""
        )));
        assert!(playlist.contains(&format!("#EXT-X-BYTERANGE:{seg0_len}@{init_len}")));
        assert!(playlist.contains(&format!(
            "#EXT-X-DISCONTINUITY\n#EXTINF:5.000000,\n#EXT-X-BYTERANGE:{seg1_len}@{}",
            init_len + seg0_len
        )));

        let proxy = crate::stream_proxy(root.clone()).unwrap();
        let proxy_base = format!("http://127.0.0.1:{}/t/{}", proxy.port, proxy.token);
        let pl_url = format!("{proxy_base}/offline/{file_id}/1?type=application%2Fvnd.apple.mpegurl");
        let pl_resp = client.get(&pl_url).send().await.unwrap();
        assert_eq!(pl_resp.status(), 200);
        assert_eq!(pl_resp.text().await.unwrap(), playlist);

        let seg_url = format!("{proxy_base}/offline/{file_id}/0?type=video%2Fmp4");
        let seg1_start = init_len + seg0_len;
        let seg1_end = seg1_start + seg1_len - 1;
        let range_resp = client
            .get(&seg_url)
            .header(reqwest::header::RANGE, format!("bytes={seg1_start}-{seg1_end}"))
            .send()
            .await
            .unwrap();
        assert_eq!(range_resp.status(), 206);
        assert_eq!(range_resp.bytes().await.unwrap().as_ref(), &seg1_expected_plain);

        drop(proxy);
        let _ = tokio::fs::remove_dir_all(root).await;
    }
}
