import { chooseLowStream, estimatedVideoMbps, nextQualityPref } from './video-quality';

describe('video quality choice', () => {
  it('guesses an original bitrate from resolution', () => {
    expect(estimatedVideoMbps(3840, 2160)).toBe(45);
    expect(estimatedVideoMbps(1080, 1920)).toBe(18);
    expect(estimatedVideoMbps(640, 480)).toBe(4);
    expect(estimatedVideoMbps(null, null)).toBe(18);
  });

  it('honours an explicit choice whatever the speed', () => {
    expect(chooseLowStream('original', 1, 3840, 2160)).toBe(false);
    expect(chooseLowStream('low', 900, 640, 480)).toBe(true);
  });

  it('in auto, plays the original only with 1.5x headroom', () => {
    // LAN: everything plays the original.
    expect(chooseLowStream('auto', 600, 3840, 2160)).toBe(false);
    // ~35 Mbps over the VPN: a 1080p clip fits, a 4K one does not.
    expect(chooseLowStream('auto', 35, 1920, 1080)).toBe(false);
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
