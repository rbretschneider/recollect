import { chooseLowStream, estimatedVideoMbps, nextQualityPref } from './video-quality';

describe('video quality choice', () => {
  it('guesses an original bitrate from resolution', () => {
    expect(estimatedVideoMbps(3840, 2160)).toBe(45);
    expect(estimatedVideoMbps(1080, 1920)).toBe(20);
    expect(estimatedVideoMbps(720, 480)).toBe(30);
    expect(estimatedVideoMbps(null, null)).toBe(20);
  });

  it('prefers the real bitrate when size and duration are known', () => {
    // 56.7 MB over 22.5 s is the real ~20 Mbps phone clip.
    expect(Math.round(estimatedVideoMbps(1080, 1920, 56_712_025, 22_542))).toBe(20);
    expect(chooseLowStream('auto', 35, 720, 480, 1_000_000, 10_000)).toBe(false);
  });

  it('honours an explicit choice whatever the speed', () => {
    expect(chooseLowStream('original', 1, 3840, 2160)).toBe(false);
    expect(chooseLowStream('low', 900, 640, 480)).toBe(true);
  });

  it('in auto, plays the original only with 1.5x headroom', () => {
    // LAN: everything plays the original.
    expect(chooseLowStream('auto', 600, 3840, 2160)).toBe(false);
    // ~35 Mbps over the VPN: a 1080p clip fits, a 4K one or an SD tape does not.
    expect(chooseLowStream('auto', 35, 1920, 1080)).toBe(false);
    expect(chooseLowStream('auto', 25, 1920, 1080)).toBe(true);
    expect(chooseLowStream('auto', 35, 720, 480)).toBe(true);
    expect(chooseLowStream('auto', 35, 3840, 2160)).toBe(true);
    // A slow hotel link sends even 1080p to the light stream.
    expect(chooseLowStream('auto', 8, 1920, 1080)).toBe(true);
  });

  it('in auto with no measurement, plays the original (a stall still falls back)', () => {
    expect(chooseLowStream('auto', null, 3840, 2160)).toBe(false);
  });

  it('cycles Auto, Full quality, Data saver', () => {
    expect(nextQualityPref('auto')).toBe('original');
    expect(nextQualityPref('original')).toBe('low');
    expect(nextQualityPref('low')).toBe('auto');
  });
});
