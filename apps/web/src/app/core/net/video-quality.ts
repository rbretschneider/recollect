/** What the viewer asked for: decide by speed, always the original, or always the light stream. */
export type VideoQualityPref = 'auto' | 'original' | 'low';

export const VIDEO_QUALITY_PREFS: readonly VideoQualityPref[] = ['auto', 'original', 'low'];

/** Plain-words labels for the viewer's quality button. */
export const VIDEO_QUALITY_LABELS: Record<VideoQualityPref, string> = {
  auto: 'Auto',
  original: 'Full quality',
  low: 'Data saver',
};

/**
 * Rough bitrate (Mbps) of an original. Uses the real file size over duration
 * when the caller has them; otherwise guesses from resolution (from the real
 * library: phone 1080p runs ~17-22 Mbps, digitised SD tapes ~30 Mbps).
 */
export function estimatedVideoMbps(
  width: number | null,
  height: number | null,
  sizeBytes?: number | null,
  durationMs?: number | null,
): number {
  if (sizeBytes && durationMs && durationMs > 0) {
    return (sizeBytes * 8) / (durationMs * 1000);
  }
  const pixels = (width ?? 0) * (height ?? 0);
  if (pixels >= 3840 * 2160 * 0.9) return 45; // 4K
  if (pixels >= 1920 * 1080 * 0.9) return 20; // 1080p
  if (pixels >= 1280 * 720 * 0.9) return 10; // 720p
  if (pixels > 0) return 30; // SD: mostly DV-class tape transfers
  return 20; // unknown: assume a modern phone clip
}

/**
 * Whether to play the light (720p ~2.5 Mbps) stream. In auto, the original
 * plays when the measured link has 1.5x headroom over the clip's likely
 * bitrate; with no measurement it plays the original (a stall still falls back).
 */
export function chooseLowStream(
  pref: VideoQualityPref,
  measuredMbps: number | null,
  width: number | null,
  height: number | null,
  sizeBytes?: number | null,
  durationMs?: number | null,
): boolean {
  if (pref === 'original') return false;
  if (pref === 'low') return true;
  if (measuredMbps === null) return false;
  return measuredMbps < estimatedVideoMbps(width, height, sizeBytes, durationMs) * 1.5;
}

export function nextQualityPref(pref: VideoQualityPref): VideoQualityPref {
  const index = VIDEO_QUALITY_PREFS.indexOf(pref);
  return VIDEO_QUALITY_PREFS[(index + 1) % VIDEO_QUALITY_PREFS.length];
}
