import { Injectable } from '@angular/core';

/** A measurement this recent is reused instead of probing again. */
const FRESH_MS = 90_000;
/** Bytes asked of the probe; ~12 ms on the LAN, ~1 s on a few-Mbps link. */
const PROBE_BYTES = 1_500_000;
/** Passive samples smaller than this say more about latency than throughput. */
const MIN_PASSIVE_BYTES = 150_000;

/**
 * End-to-end download speed as this device actually sees it, including a home
 * server's upload on the far side of a VPN. The browser's own connection hint
 * only knows the local wifi/cell link, so this measures real transfers:
 * passively from large image downloads, and with a small probe on demand.
 */
@Injectable({ providedIn: 'root' })
export class NetworkSpeedService {
  private last: { mbps: number; at: number } | null = null;
  private inflight: Promise<number | null> | null = null;

  constructor() {
    if (typeof PerformanceObserver === 'undefined') {
      return;
    }
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
          this.observe(entry);
        }
      }).observe({ type: 'resource', buffered: false });
    } catch {
      // Older browser without resource timing: probe-only.
    }
  }

  /** The latest measurement if fresh, else a probe capped at `maxMs`; null if unknown. */
  async measure(maxMs = 1200): Promise<number | null> {
    if (this.last && Date.now() - this.last.at < FRESH_MS) {
      return this.last.mbps;
    }
    this.inflight ??= this.probe(maxMs).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** Records a measured speed from elsewhere (e.g. a stall proves the link is slow). */
  record(mbps: number): void {
    this.last = { mbps, at: Date.now() };
  }

  private observe(entry: PerformanceResourceTiming): void {
    if (!entry.name.includes('/thumb/') || entry.transferSize < MIN_PASSIVE_BYTES) {
      return;
    }
    const ms = entry.responseEnd - entry.requestStart;
    if (ms > 0) {
      this.blend((entry.transferSize * 8) / (ms * 1000));
    }
  }

  private blend(mbps: number): void {
    const fresh = this.last && Date.now() - this.last.at < FRESH_MS;
    this.record(fresh && this.last ? this.last.mbps * 0.6 + mbps * 0.4 : mbps);
  }

  private async probe(maxMs: number): Promise<number | null> {
    const controller = new AbortController();
    const started = performance.now();
    const timer = setTimeout(() => controller.abort(), maxMs);
    let bytes = 0;
    try {
      const response = await fetch(`/api/v1/assets/net/probe?bytes=${PROBE_BYTES}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        return null;
      }
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
      }
    } catch {
      // Aborted at the cap: what arrived so far (maybe nothing) is the
      // measurement. Any other failure means "unknown", not "slow".
      if (!controller.signal.aborted) {
        return null;
      }
    } finally {
      clearTimeout(timer);
    }
    const ms = performance.now() - started;
    const mbps = (bytes * 8) / (Math.max(ms, 1) * 1000);
    this.record(mbps);
    return mbps;
  }
}
