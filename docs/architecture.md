# Architecture

A concise map of how the code is layered today, the dependency directions that
are allowed, and the shared pieces to reuse before writing new ones. For product
intent see [frd.md](frd.md); for the schema see [data-model.md](data-model.md).

## Baseline

### Server (`apps/server/src`, NestJS + Drizzle/Postgres)

- **Feature modules:** `assets`, `albums`, `sharing`, `contributions`, `library`,
  `media`, `jobs`, `memories`, `people`, `backup`, `cleanup`, `trash`, `push`,
  `search`, `dashboard` and others.
- **Cross-cutting:** `database` (schema and the `DATABASE` token), `config`
  (`APP_CONFIG`), `auth`.
- **Allowed directions:** controller -> service -> database/config. Feature
  modules may use `assets` services and `media`. `media` and `database` depend on
  no feature module. Public controllers (`sharing`, `contributions`) reuse the
  `assets` media streamer rather than re-implementing playback.
- **Reuse:**
  - `AssetArchiveService` (`assets/asset-archive.service.ts`): zip streaming for
    albums and assets.
  - `AssetMediaStreamer` (`assets/asset-media-streamer.ts`) with
    `StreamTranscodeService` (`media/stream-transcode.service.ts`): the single
    `?q=` playback path.
  - `normalizeCaptionText` and `AssetCaptionsService`
    (`assets/asset-captions.service.ts`).
  - `ScanNotificationGuard` (`library/scan-notification.guard.ts`): the
    bearer-token pattern for machine-to-machine endpoints.
  - The job queue (`jobs`).

### Web (`apps/web/src/app`, Angular)

- **Layers:** `core` (api services, net, helpers) <- `shared` <- `features/*`.
  `core` and `shared` must not import from `features` (verified: no such imports).
- **Feature-to-feature:** only through `features/viewer`, the de facto shared
  asset viewer.
- **Reuse:** `core/api/*-api.service`, `core/download.ts`, `core/format-date.ts`,
  `core/net/*` (`NetworkSpeedService`, `video-quality`), `shared/share-button`,
  `shared/selection-bar`.
- **Rules that shape the code:** viewing speed comes first, enhancements are never
  awaited on the critical path, and sheets portal to `body`.

## Health check after #4..#17 (2026-12-20)

### Scope and evidence limits

- Reviewed: merged PRs #4..#17, reconstructed from `git log` and merge commits
  because no earlier checkpoint or verified base exists. Themes: carousel/slideshow
  (#8-#11, #16), public-link copy (#12), private captions (#13) and viewer
  subtitles (#17), bulk download (#14), scan notification (#15), and the video
  streaming commits `1f46d77` and `e5625ed`. Commits outside this range may be
  mislabelled. Only modules touched by these changes were examined.
- Static tools: none of `jscpd`, `eslint`, `madge`, `dpdm`, `knip`, `ts-prune`
  is present in `node_modules/.bin`, and nothing was installed. All findings below
  are manual (grep, `wc -l`, reading code) and carry lower confidence than
  tool-backed results.
- Tests were not run: this change only adds documentation.

### Findings (ranked)

**Medium**

1. **Layering (web): feature -> feature dependency.**
   `features/dashboard/slideshow-overlay.ts:1-2` imports `CaptionChange` and
   `CaptionDetailState` from `features/viewer/` (`asset-captions.ts`,
   `caption-detail-state.ts`), and `:18` imports `AssetInfoPanel`. The caption
   model/state is not viewer-specific and fits `shared/` or `core/`.
2. **SOLID / size (web): `asset-viewer.ts` is 1006 lines**
   (`slideshow-overlay.ts` is 773). Video-quality preference persistence
   (`VIDEO_QUALITY_KEY`, `readQualityPref`, lines ~49-60), the low-stream decision
   (~374-410) and stall handling (~413, ~484) sit inside the component, and
   `NetworkSpeedService` is injected only here. They could live in a small
   playback-source service, leaving the component to render.
3. **Test gap (web): `core/net/network-speed.service.ts` has no spec**, while
   its sibling `video-quality.ts` does. `core/download.ts` has no spec of its own
   and is not referenced by any spec in `apps/web` (only the pure helpers in
   `video-quality` are unit-tested).

**Low**

4. **Duplication (server): playback entry points.** `assets.controller.ts:243`,
   `sharing/public-share.controller.ts:80` and
   `contributions/public-contribute.controller.ts:110` each take `@Query('q')` and
   forward to `streamPlayback`. They are thin, so this is acceptable; a shared
   decorator or DTO is optional and only worthwhile if more parameters appear.
5. **Duplication (server): denormalised caption label.** `people/people.service.ts`
   writes `saidByLabel` in the create path (~117), merge (~120) and rename
   (~288). Three small writers of the same denormalised column risk drift; a
   private helper would centralise it.
6. **Test gap (server): `assets/asset-media-streamer.ts` has no spec of its own.**
   `media/stream-transcode.service.spec.ts` covers the transcoder; the
   in-progress and cache-hit paths through the streamer are covered only
   indirectly.
7. **Duplication (web), unconfirmed:** caption attribution is rendered in
   `viewer/asset-captions.html` and in the viewer subtitles; the slideshow also
   carries both a `caption` slide field and `currentCaption`. These serve
   different surfaces (editor vs. overlay) and were not judged worth acting on.

**Confirmed healthy**

- `core`/`shared` never import `features`.
- `AssetArchiveService`, `AssetMediaStreamer` and `normalizeCaptionText` are
  shared, not copied. Caption text validation lives in one place
  (`asset-captions.service.ts:22`, used at lines 55 and 83).
- `ScanNotificationGuard` has a single use (`scan-notification.controller.ts`).
  Extract a generic bearer guard only when a second machine endpoint appears.
- Server captions and scan notification have specs (`asset-captions.*.spec.ts`,
  `scan-notification.controller.spec.ts`); the `asset-info-panel` extraction is a
  good model for splitting large components.
- Dead code: no unreferenced exports were found in `video-quality.ts` or
  `download.ts` by grep; without `knip` this is not exhaustive.

### Follow-ups

No refactor tickets were filed by this change (the authoring environment had no
access to the tracker). Candidates, each one subsystem and behaviour-preserving:

- **A (web):** extract the playback-source/quality decision from
  `asset-viewer.ts` into a service, and add specs for `NetworkSpeedService`.
- **B (web):** move `CaptionChange` and `CaptionDetailState` to a shared
  location so the slideshow no longer imports from `features/viewer`.
- **C (server):** a single helper for writing `saidByLabel` in
  `people.service.ts`, with a test that rename and merge keep captions in sync.

### Recommendations (direction, not for autonomous work)

- Consider treating `features/viewer` as a shared library, or splitting the web
  app into libraries, if more features need the viewer. This is a larger
  decision and is left to the owner.
