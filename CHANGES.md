# Web part — photo/video attachments on Cloudinary Free (build, NOT deployed)

This folder is a copy of `hidden_files/build/web/` with ONE change of media
storage: **Firebase Storage → Cloudinary Free (unsigned upload)**. The
original web build is untouched. Nothing was pushed to GitHub or deployed,
and no real Cloudinary credentials are in the code (placeholders only).

## What Yidnekachew must fill in (only place: top of `config.js`)

```js
var CLOUDINARY_CLOUD_NAME = "YOUR_CLOUD_NAME";         // Dashboard home page: "Cloud name"
var CLOUDINARY_UPLOAD_PRESET = "YOUR_UPLOAD_PRESET";   // Settings → Upload → Upload presets
                                                       // → Add upload preset → Signing mode: UNSIGNED
```

Simple step comments are at the top of `config.js`. Never put the Cloudinary
API secret in the web app — unsigned upload needs no secret.
Recommended in the preset, if the options are shown: restrict allowed
formats to `jpg,mp4,mov,webm` and set a max file size, because anyone who
can open the form could otherwise use the preset name to upload other files
to the free account.

**Until the placeholders are replaced:** attaching works, but on send the
upload is refused locally (no request is made) with a clear message naming
the missing `config.js` values; the work-order **text is still sent** with
`media_failed: true` and the nurse sees the EN/Amharic "tell Biomedical"
message plus that reason. The order is never lost.

## Files changed vs `build/web/`

| File | Change |
|---|---|
| `config.js` | Single Cloudinary config block at the top (two placeholders + where to get them). Firebase `projectId`/`apiKey`/`USE_ANONYMOUS_AUTH` kept exactly; bucket constant removed. |
| `attachments.js` | Upload = Cloudinary unsigned `POST https://api.cloudinary.com/v1_1/{cloud_name}/image/upload` or `/video/upload` (FormData: `file`, `upload_preset`, `folder=work_orders/{orderId}`, `public_id`, `tags`). Placeholder/blank config validated before any fetch. No separate thumbnail upload (URL transform instead). Metadata below. |
| `index.html` | Comments updated; permanent media failure now also shows the concrete reason (e.g. Cloudinary not configured) in the existing EN/Amharic box. Submit flow unchanged otherwise. |
| `sw.js` | Cache `icu-v4` → `icu-v5` so phones pick up the new `config.js`/`attachments.js`. |
| `CHANGES.md` | This file. |

Unchanged: `README.md`, `manifest.json`, `header.jpg`, `icu_bg.jpg`,
`logo.jpg`, `icon-192.png`, `icon-512.png`.

## Kept behaviour (unchanged from the Firebase Storage build)

- 📎 beside "Work order description requested" → Camera / Photos / Videos /
  Files menu; warning **"No patient in frame / በሽተኛ እንዳይታይ — equipment
  only"** in menu and attach area; max 5 photos, max 2 videos; thumbnails
  🖼️ img1..img5 / 🎬 vid1..vid2, tap preview, ✕ remove.
- Photos compressed in browser: long edge 1600 px, JPEG ~300 KB typical
  (quality steps down above 450 KiB), canvas re-encode strips EXIF/GPS.
  Local 320 px thumb still generated for the preview strip only.
- Video MP4/MOV/WebM, ≤20 s, <10 MB, EN/Amharic rejection messages.
- **Upload before Firestore**: media uploads first, then the Firestore
  document is created with the same client orderId as document ID (Android
  only reacts to ADDED documents). Firestore anonymous auth unchanged
  (token sent to Firestore only; Cloudinary upload is unsigned).
- Offline: order + compressed blobs queue in the existing localStorage
  outbox + IndexedDB; retry uploads media first, then posts the document.
  Connectivity/5xx/429 upload failures stay queued; permanent failures
  (incl. placeholder config) send the text with `media_failed: true`.

## Cloudinary naming + Firestore metadata contract

- Folder: `work_orders/{orderId}`; `public_id` sent as
  `{orderId}_{label}_{24 hex random chars}` (96-bit random, fresh per
  attempt) so delivery URLs are unguessable — Cloudinary Free URLs are
  public to anyone holding the link, hence also the no-patient warning.
  Tags: `work_order,{orderId},{label}`.
- Each `attachments[]` map now carries: `id, kind, label, slot, public_id`
  (full, incl. folder), `storage_path` (= `public_id`, alias for older
  readers), `thumb_path` (`""` — thumbnail is a transform, not a file),
  `folder, mime, bytes, width, height, duration_s, download_url`
  (= Cloudinary `secure_url`), `secure_url, thumb_download_url, thumb_url`,
  plus `resource_type` and `format` when returned, and `duration` (float
  seconds) when returned (videos). `bytes/width/height` prefer Cloudinary's
  returned values, falling back to the phone's measurements.
- Thumbnails by transform, no extra upload: image
  `.../upload/w_300/...`; video poster `.../upload/so_0,w_300/....jpg`.

## Honest limits / notes

- Delivery URLs are public-if-known (unguessable random `public_id` +
  no-patient rule mitigate; signed/private delivery is not a Free unsigned
  feature). Deleting a work order does not delete Cloudinary files from the
  phone (that would need the API secret) — cleanup is manual in the
  Cloudinary Media Library, by folder `work_orders/{orderId}` / tag.
- A retry after a lost upload response uses a fresh random `public_id`, so
  it can leave one unreferenced copy in Cloudinary (metadata points at the
  successful one). Harmless on Free quota at this volume; noted for honesty.
- Not tested live: no real Cloudinary account/preset was used. First live
  test after filling `config.js`: one order with 1 photo + 1 short video,
  confirm both appear under `work_orders/{orderId}` in the Media Library
  and the Android side opens `download_url` / `thumb_download_url`.

## Tests run (headless, Node 24, mocked fetch — `../tests/`)

- `node --check`: `config.js`, `attachments.js`, `sw.js`, extracted inline
  script from `index.html`, test file — all pass.
- `node ../tests/cloudinary-upload.test.js`: **11 passed, 0 failed** —
  placeholder config on top of `config.js` + Firestore config preserved;
  no bucket/paid-plan references in web code; placeholder/blank config →
  clear `cloudinary_not_configured` error, zero fetch calls, `media_failed`
  with text fields intact; image upload endpoint/FormData (`upload_preset`,
  folder, unguessable `public_id`, tags, filename, no key/secret) and
  metadata/`w_300` thumb parsing; video `/video/upload`, `so_0,w_300`
  poster `.jpg`, `duration`/`duration_s`; `public_id` uniqueness (200);
  error classification (400 permanent, 500/429/offline = queue, missing
  `secure_url` permanent); kept labels/video-limit/warning; `index.html`
  📎 wiring and upload-before-Firestore order.
