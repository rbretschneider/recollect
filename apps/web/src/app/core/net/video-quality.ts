/** What the viewer asked for: decide by speed, always the original, or always the light stream. */
export type VideoQualityPref = 'auto' | 'original' | 'low';

export const VIDEO_QUALITY_PREFS: readonly VideoQualityPref[] = ['auto', 'original', 'low'];

/** Plain-words labels for the viewer's quality button. */
export const VIDEO_QUALITY_LABELS: Record<VideoQualityPref, string> = {
  auto: 'Auto',
  original: 'Full quality',
  low: 'Data saver',
};

/** Rough bitrate (Mbps) of a phone/camera original, from its resolution alone. */
export function estimatedVideoMbps(width: number | null, height: number | null): number {
  const pixels = (width ?? 0) * (height ?? 0);
  if (pixels >= 3840 * 2160 * 0.9) return 45; // 4K
  if (pixels >= 1920 * 1080 * 0.9) return 18; // 1080p
  if (pixels >= 1280 * 720 * 0.9) return 8; // 720p
  if (pixels > 0) return 4; // SD / old tapes
  return 18; // unknown: assume a modern phone clip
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
): boolean {
  if (pref === 'original') return false;
  if (pref === 'low') return true;
  if (measuredMbps === null) return false;
  return measuredMbps < estimatedVideoMbps(width, height) * 1.5;
}

export function nextQualityPref(pref: VideoQualityPref): VideoQualityPref {
  const index = VIDEO_QUALITY_PREFS.indexOf(pref);
  return VIDEO_QUALITY_PREFS[(index + 1) % VIDEO_QUALITY_PREFS.length];
}
