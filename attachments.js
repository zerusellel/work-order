/* attachments.js — photo/video attachments for the ICU work-order form.
 *
 * Nurse flow: tap 📎 beside "Work order description requested" ->
 * Camera / Photos / Videos / Files menu -> thumbnails (🖼️ img1.., 🎬 vid1..)
 * under the description -> tap to preview, ✕ to remove before sending.
 *
 * Submit ordering (critical): media is uploaded to Cloudinary (Free plan,
 * unsigned upload) BEFORE the Firestore work-order document is created,
 * because the Android app only reacts to ADDED documents. The document
 * carries attachment metadata only (Cloudinary secure_url/public_id, type,
 * size, dimensions) — never base64 media.
 *
 * Config (config.js):
 *   CLOUDINARY_CLOUD_NAME / CLOUDINARY_UPLOAD_PRESET (window.CLOUDINARY)
 *                       the two Cloudinary values to fill in; placeholders
 *                       ("YOUR_CLOUD_NAME"/"YOUR_UPLOAD_PRESET") make media
 *                       upload fail clearly (media_failed) while the text
 *                       order is still sent — never lost.
 *   USE_ANONYMOUS_AUTH  (window.FB) true = sign in anonymously via REST and
 *                       send the token to Firestore; if anonymous auth is
 *                       not enabled in the console this silently falls back
 *                       to the old unauthenticated behaviour, so it is safe
 *                       to leave on before the rules are tightened. Media
 *                       upload itself needs no Firebase token (unsigned
 *                       Cloudinary preset, no API secret on the phone).
 *
 * Privacy: photos are re-encoded through a canvas (long edge 1600 px,
 * JPEG ~0.8), which strips EXIF/GPS. Orientation is baked in first.
 */
(function (global) {
  'use strict';

  var FB = global.FB || {};
  var USE_ANONYMOUS_AUTH = FB.USE_ANONYMOUS_AUTH !== false; /* default true */

  /* Read Cloudinary config fresh on every upload (config.js sets
     window.CLOUDINARY). Placeholders/blank = not configured yet. */
  function cloudinaryConfig() {
    var c = global.CLOUDINARY || {};
    return {
      cloudName: String(c.CLOUDINARY_CLOUD_NAME || c.cloudName || '').trim(),
      uploadPreset: String(c.CLOUDINARY_UPLOAD_PRESET || c.uploadPreset || '').trim()
    };
  }
  function cloudinaryConfigError(cfg) {
    cfg = cfg || cloudinaryConfig();
    var missing = [];
    if (!cfg.cloudName || cfg.cloudName === 'YOUR_CLOUD_NAME') missing.push('CLOUDINARY_CLOUD_NAME');
    if (!cfg.uploadPreset || cfg.uploadPreset === 'YOUR_UPLOAD_PRESET') missing.push('CLOUDINARY_UPLOAD_PRESET');
    if (!missing.length) return null;
    var e = new Error('Cloudinary is not configured yet: set ' + missing.join(' and ') +
      ' in config.js (see the comments at the top of config.js). ' +
      'Photo/video could not be uploaded; the work-order text will still be sent. / ' +
      'ፎቶ/ቪዲዮው አልተላከም፤ ትዕዛዙ ግን ይላካል። እባክዎ ለባዮሜዲካል ይንገሩ።');
    e.code = 'cloudinary_not_configured';
    e.net = false; /* permanent until config is filled in: send text, flag media_failed, do not queue-loop */
    return e;
  }

  var MAX_PHOTOS = 5;
  var MAX_VIDEOS = 2;
  var PHOTO_LONG_EDGE = 1600;
  var PHOTO_QUALITY = 0.8;
  var PHOTO_MAX_BYTES = 450 * 1024; /* iterate quality down above this */
  var THUMB_LONG_EDGE = 320;
  var VIDEO_MAX_SECONDS = 20;
  var VIDEO_MAX_BYTES = 10 * 1024 * 1024; /* keep videos small for Cloudinary Free + weak uplink */
  var THUMB_MAX_BYTES = 200 * 1024;      /* local preview thumb cap (not uploaded: Cloudinary makes thumbs by URL transform) */
  var VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' };
  var VIDEO_EXTS = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };

  var WARN = '⚠️ No patient in frame / በሽተኛ እንዳይታይ — equipment only.';
  var LIMITS = 'Max 5 photos, max 2 videos (each ≤20 s, ≤10 MB; 720p, 2–3 MB is best). ' +
               'ቢበዛ 5 ፎቶ፣ 2 ቪዲዮ (እያንዳንዱ ≤20 ሰከንድ፣ ≤10 MB)።';

  var items = [];        /* {uid,kind,label,blob,thumbBlob,mime,bytes,width,height,duration_s,url} */
  var ui = { toast: function () {}, box: function () { return Promise.resolve(true); } };
  var busy = false;
  var uidSeq = 0;

  function uid() {
    uidSeq += 1;
    return 'att_' + Date.now().toString(36) + '_' + uidSeq.toString(36) +
           Math.random().toString(36).slice(2, 7);
  }
  /* Client-generated order ID, 8-64 chars. Used as the Cloudinary folder
     work_orders/{orderId} AND the Firestore document ID. */
  function newClientOrderId() {
    return 'wo_' + Date.now().toString(36) + '_' +
           Math.random().toString(36).slice(2, 10) +
           Math.random().toString(36).slice(2, 6);
  }

  /* ---------------- pure helpers (unit-tested headless) ---------------- */

  /* Scale (w,h) so the long edge is at most maxEdge; never upscale. */
  function computeScale(w, h, maxEdge) {
    var long = Math.max(w, h);
    if (!long || long <= maxEdge) return { width: w, height: h, scale: 1 };
    var s = maxEdge / long;
    return { width: Math.max(1, Math.round(w * s)),
             height: Math.max(1, Math.round(h * s)), scale: s };
  }

  /* Try qualities in order; return the first encoding <= maxBytes,
     otherwise the smallest one produced. encode(q) -> Promise<Blob-like{size}>. */
  function iterativeEncode(encode, qualities, maxBytes) {
    var best = null, attempts = 0;
    function step(i) {
      if (i >= qualities.length) return Promise.resolve(best);
      attempts += 1;
      return Promise.resolve(encode(qualities[i])).then(function (blob) {
        var cand = { blob: blob, quality: qualities[i], attempts: attempts };
        if (!best || blob.size < best.blob.size) best = cand;
        if (blob.size <= maxBytes) return cand;
        return step(i + 1);
      });
    }
    return step(0);
  }

  function videoMime(file) {
    if (file && VIDEO_TYPES[file.type]) return file.type;
    var m = /\.([a-z0-9]+)$/i.exec((file && file.name) || '');
    if (m && VIDEO_EXTS[m[1].toLowerCase()]) return VIDEO_EXTS[m[1].toLowerCase()];
    return null;
  }

  /* Returns null when acceptable, else {code, message} (EN + Amharic). */
  function validateVideoMeta(meta) {
    if (!meta || !VIDEO_TYPES[meta.mime]) {
      return { code: 'type', message: 'Video must be MP4, MOV or WebM. / ቪዲዮው MP4፣ MOV ወይም WebM መሆን አለበት።' };
    }
    if (meta.bytes >= VIDEO_MAX_BYTES) {
      return { code: 'size', message: 'Video too large (max 10 MB). Record shorter, or 720p (2–3 MB is best). / ቪዲዮው በጣም ትልቅ ነው (ቢበዛ 10 MB)። አጭር ወይም 720p ይቅረጹ።' };
    }
    /* 0.5 s tolerance for container duration rounding. */
    if (meta.duration_s > VIDEO_MAX_SECONDS + 0.5) {
      return { code: 'duration', message: 'Video too long (max 20 seconds). Please record a shorter video. / ቪዲዮው በጣም ረጅም ነው (ቢበዛ 20 ሰከንድ)። አጭር ቪዲዮ ይቅረጹ።' };
    }
    return null;
  }

  /* Renumber per kind: photos img1..imgN, videos vid1..vidN (in list order). */
  function renumber(list) {
    var p = 0, v = 0;
    list.forEach(function (it) {
      it.label = it.kind === 'photo' ? 'img' + (++p) : 'vid' + (++v);
    });
    return list;
  }

  function extForMime(mime) {
    return VIDEO_TYPES[mime] || (mime === 'image/jpeg' ? 'jpg' : 'bin');
  }
  /* Cloudinary layout: folder = work_orders/{orderId} ({orderId} is also
     the Firestore document ID), public_id = {orderId}_{label}_{random}.
     The random part makes the delivery URL unguessable — important because
     Cloudinary Free delivery URLs are public to anyone who has the link.
     A fresh random part is used on every upload attempt, so a retry after
     a lost response can never collide with the earlier attempt (at worst
     it leaves one unreferenced copy). Labels stay img1.. / vid1.. . */
  function randomSuffix() {
    try {
      var a = new Uint8Array(12); /* 96 bits */
      (global.crypto || {}).getRandomValues(a);
      return Array.prototype.map.call(a, function (b) {
        return ('0' + b.toString(16)).slice(-2);
      }).join('');
    } catch (e) {
      var out = '';
      while (out.length < 24) out += Math.random().toString(36).slice(2);
      return out.slice(0, 24);
    }
  }
  function cloudinaryFolder(orderId) { return 'work_orders/' + orderId; }
  function makePublicId(orderId, item) {
    return orderId + '_' + item.label + '_' + randomSuffix();
  }
  function cloudinaryEndpoint(cloudName, item) {
    var type = (item && (item.kind === 'video' ||
                String(item.mime || '').indexOf('video/') === 0))
               ? 'video' : 'image';
    return 'https://api.cloudinary.com/v1_1/' +
           encodeURIComponent(cloudName) + '/' + type + '/upload';
  }
  /* Thumbnail by URL transform — no separate thumb upload:
     image: .../upload/w_300/...   video poster: .../upload/so_0,w_300/....jpg */
  function cloudinaryThumbUrl(secureUrl, item) {
    if (!secureUrl) return '';
    var marker = '/upload/';
    var i = secureUrl.indexOf(marker);
    if (i < 0) return '';
    var isVideo = item && (item.kind === 'video' || item.resource_type === 'video' ||
                  String(item.mime || '').indexOf('video/') === 0);
    var head = secureUrl.slice(0, i + marker.length);
    var tail = secureUrl.slice(i + marker.length);
    if (isVideo) {
      tail = tail.replace(/\.[a-z0-9]+(\?.*)?$/i, '.jpg$1');
      return head + 'so_0,w_300/' + tail;
    }
    return head + 'w_300/' + tail;
  }

  /* Firestore REST typed-value encoding (matches existing POST shape). */
  function fsValue(v) {
    if (typeof v === 'string') return { stringValue: v };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') {
      return Number.isInteger(v) ? { integerValue: String(v) }
                                 : { doubleValue: v };
    }
    if (Array.isArray(v)) return { arrayValue: { values: v.map(fsValue) } };
    var fields = {};
    Object.keys(v).forEach(function (k) { fields[k] = fsValue(v[k]); });
    return { mapValue: { fields: fields } };
  }

  /* Attachment metadata as stored in the Firestore document.
     result = parsed Cloudinary upload response (see parseCloudinaryResponse).
     download_url carries Cloudinary's secure_url (name kept for the
     Android app / PDF links); thumb URLs are Cloudinary transforms. */
  function attachmentMeta(item, clientOrderId, result) {
    result = result || {};
    var secureUrl = result.secure_url || '';
    var thumbUrl = cloudinaryThumbUrl(secureUrl, {
      kind: item.kind, mime: item.mime, resource_type: result.resource_type
    });
    var meta = {
      id: item.uid,
      kind: item.kind,                 /* photo | video */
      label: item.label,               /* img1.. / vid1.. */
      slot: 'other',
      /* public_id (incl. folder) is the Cloudinary identity of the file;
         storage_path kept as its alias for older readers, thumb_path is
         empty because the thumbnail is a transform, not a stored file. */
      public_id: result.public_id || '',
      storage_path: result.public_id || '',
      thumb_path: '',
      folder: cloudinaryFolder(clientOrderId),
      mime: item.mime,
      bytes: (typeof result.bytes === 'number' && result.bytes > 0)
             ? result.bytes : item.bytes,
      width: result.width || item.width || 0,
      height: result.height || item.height || 0,
      duration_s: Math.round(
        (typeof result.duration === 'number' && result.duration > 0)
        ? result.duration : (item.duration_s || 0)),
      download_url: secureUrl,
      secure_url: secureUrl,
      thumb_download_url: thumbUrl,
      thumb_url: thumbUrl
    };
    if (result.resource_type) meta.resource_type = result.resource_type;
    if (result.format) meta.format = result.format;
    if (typeof result.duration === 'number') meta.duration = result.duration;
    return meta;
  }

  /* Normalise a Cloudinary upload JSON response; throws (permanent) when
     it carries no usable secure_url. */
  function parseCloudinaryResponse(j) {
    if (!j || !j.secure_url) {
      var e = new Error('Cloudinary upload returned no secure_url' +
        (j && j.error && j.error.message ? ': ' + j.error.message : ''));
      e.code = 'cloudinary_bad_response'; e.net = false;
      throw e;
    }
    return {
      secure_url: j.secure_url,
      public_id: j.public_id || '',
      resource_type: j.resource_type || '',
      bytes: typeof j.bytes === 'number' ? j.bytes : undefined,
      format: j.format || '',
      width: j.width || undefined,
      height: j.height || undefined,
      duration: typeof j.duration === 'number' ? j.duration : undefined
    };
  }

  /* Full Firestore document body: original fields unchanged, plus
     attachments[] and media_failed. */
  function docFields(order, metas, mediaFailed) {
    var doc = {};
    Object.keys(order).forEach(function (k) { doc[k] = order[k]; });
    doc.attachments = metas || [];
    doc.media_failed = !!mediaFailed;
    var fields = {};
    Object.keys(doc).forEach(function (k) { fields[k] = fsValue(doc[k]); });
    return { fields: fields };
  }

  /* ---------------- anonymous auth (REST, graceful fallback) ---------------- */

  var authCache = null; /* {token, exp} */
  try {
    var saved = JSON.parse(global.localStorage.getItem('wo_auth') || 'null');
    if (saved && saved.token && saved.exp > Date.now()) authCache = saved;
  } catch (e) { /* storage unavailable */ }

  function saveAuth(token, expiresInSec, refreshToken) {
    authCache = { token: token, exp: Date.now() + (expiresInSec - 60) * 1000,
                  refreshToken: refreshToken || (authCache && authCache.refreshToken) || '' };
    try { global.localStorage.setItem('wo_auth', JSON.stringify(authCache)); } catch (e) {}
    return token;
  }

  function authToken() {
    if (!USE_ANONYMOUS_AUTH || !FB.apiKey) return Promise.resolve(null);
    if (authCache && authCache.exp > Date.now()) return Promise.resolve(authCache.token);
    var refresh = authCache && authCache.refreshToken;
    var req = refresh
      ? fetch('https://securetoken.googleapis.com/v1/token?key=' +
              encodeURIComponent(FB.apiKey), {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(refresh)
        }).then(function (r) {
          if (!r.ok) throw new Error('refresh ' + r.status);
          return r.json();
        }).then(function (j) {
          return saveAuth(j.id_token, Number(j.expires_in || 3600), j.refresh_token);
        })
      : Promise.reject(new Error('no refresh token'));
    return req.catch(function () {
      /* Fresh anonymous sign-in for Firestore. Enable Anonymous auth in
         Firebase console (Authentication > Sign-in method) BEFORE
         publishing authenticated Firestore rules. Until then, if it is
         disabled this fails and we fall back to no token, which keeps
         working while rules are still open. (Cloudinary media upload is
         unsigned and does not use this token.) */
      return fetch('https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=' +
                   encodeURIComponent(FB.apiKey), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ returnSecureToken: true })
      }).then(function (r) {
        if (!r.ok) throw new Error('signUp ' + r.status);
        return r.json();
      }).then(function (j) {
        return saveAuth(j.idToken, Number(j.expiresIn || 3600), j.refreshToken);
      });
    }).catch(function () { return null; });
  }

  function authHeaders() {
    return authToken().then(function (t) {
      return t ? { Authorization: 'Bearer ' + t } : {};
    });
  }

  /* ---------------- Cloudinary unsigned upload ---------------- */

  /* FormData for one unsigned upload. No API key/secret is sent — the
     unsigned upload preset (config.js) is what authorises it. */
  function buildCloudinaryFormData(cfg, clientOrderId, item, publicId) {
    var fd = new FormData();
    var filename = item.label + '.' + extForMime(item.mime);
    try { fd.append('file', item.blob, filename); }
    catch (e) { fd.append('file', item.blob); }
    fd.append('upload_preset', cfg.uploadPreset);
    fd.append('folder', cloudinaryFolder(clientOrderId));
    fd.append('public_id', publicId);
    fd.append('tags', 'work_order,' + clientOrderId + ',' + item.label);
    return fd;
  }

  /* Upload one item to Cloudinary. Resolves attachment metadata; rejects
     with err.net=true for connectivity/5xx/429 failures (caller queues and
     retries) and err.net=false for permanent ones — including placeholder
     config, where NO request is made at all (caller still sends the text
     order with media_failed=true). */
  function uploadItem(clientOrderId, item) {
    var cfg = cloudinaryConfig();
    var cfgErr = cloudinaryConfigError(cfg);
    if (cfgErr) return Promise.reject(cfgErr);
    var publicId = makePublicId(clientOrderId, item);
    var url = cloudinaryEndpoint(cfg.cloudName, item);
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl && setTimeout(function () { ctrl.abort(); },
                                  item.kind === 'video' ? 180000 : 90000);
    function done() { if (timer) clearTimeout(timer); }
    return fetch(url, {
      method: 'POST',
      body: buildCloudinaryFormData(cfg, clientOrderId, item, publicId),
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      done();
      return r.json().catch(function () { return null; }).then(function (j) {
        if (!r.ok) {
          var msg = (j && j.error && j.error.message) || ('HTTP ' + r.status);
          var e = new Error('Cloudinary upload failed (' + r.status + '): ' + msg);
          e.status = r.status;
          e.code = 'cloudinary_upload_failed';
          e.net = r.status >= 500 || r.status === 429;
          throw e;
        }
        return attachmentMeta(item, clientOrderId, parseCloudinaryResponse(j));
      });
    }, function (err) {
      done();
      var e = new Error('No internet connection (upload)');
      e.net = true; e.cause = err;
      throw e;
    });
  }

  /* Upload all current items sequentially (low-end phones, weak uplink).
     Never throws: returns {metas, failures:[{item,error}], netFailed}. */
  function uploadAll(clientOrderId, onProgress) {
    var metas = [], failures = [], i = 0;
    function next() {
      if (i >= items.length) {
        return Promise.resolve({
          metas: metas, failures: failures,
          netFailed: failures.some(function (f) { return f.error && f.error.net; })
        });
      }
      var item = items[i]; i += 1;
      if (onProgress) onProgress(item.label, i, items.length);
      return uploadItem(clientOrderId, item).then(function (meta) {
        metas.push(meta); return next();
      }, function (err) {
        failures.push({ item: item, error: err }); return next();
      });
    }
    return next();
  }

  /* ---------------- IndexedDB blob store for the offline queue ---------------- */

  function idb() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) return reject(new Error('IndexedDB unavailable'));
      var req = global.indexedDB.open('icu_wo_media', 1);
      req.onupgradeneeded = function () { req.result.createObjectStore('blobs'); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function idbOp(mode, fn) {
    return idb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('blobs', mode);
        var req = fn(tx.objectStore('blobs'));
        tx.oncomplete = function () { db.close(); resolve(req && req.result); };
        tx.onerror = function () { db.close(); reject(tx.error); };
        tx.onabort = function () { db.close(); reject(tx.error); };
      });
    });
  }
  var blobKey = function (queueId, itemUid, thumb) {
    return queueId + ':' + itemUid + (thumb ? ':thumb' : '');
  };

  /* Descriptors are what the localStorage outbox entry keeps; the blobs
     themselves go to IndexedDB keyed by queue id. */
  function descriptors() {
    return items.map(function (it) {
      return { uid: it.uid, kind: it.kind, label: it.label, mime: it.mime,
               bytes: it.bytes, width: it.width || 0, height: it.height || 0,
               duration_s: it.duration_s || 0, hasThumb: !!it.thumbBlob };
    });
  }

  /* Store current items' blobs for queue entry id. Resolves true/false —
     false means IndexedDB unavailable/full; caller queues text-only with
     media_failed=true and tells the nurse (never silently dropped). */
  function storeQueued(queueId) {
    var puts = [];
    items.forEach(function (it) {
      puts.push([blobKey(queueId, it.uid), it.blob]);
      if (it.thumbBlob) puts.push([blobKey(queueId, it.uid, true), it.thumbBlob]);
    });
    return idbOp('readwrite', function (store) {
      puts.forEach(function (p) { store.put(p[1], p[0]); });
    }).then(function () { return true; }, function () { return false; });
  }

  function deleteQueued(entry) {
    if (!entry || !entry.pending || !entry.pending.length) return Promise.resolve();
    return idbOp('readwrite', function (store) {
      entry.pending.forEach(function (d) {
        store.delete(blobKey(entry.id, d.uid));
        store.delete(blobKey(entry.id, d.uid, true));
      });
    }).catch(function () {});
  }

  /* Retry a queued entry's pending media: load blobs, upload, return
     {metas, mediaFailed}. Throws (err.net) on connectivity failure so the
     caller keeps the entry queued; permanent failures set mediaFailed. */
  function retryEntry(entry) {
    var metas = (entry.metas || []).slice();
    var mediaFailed = !!entry.media_failed;
    var pending = entry.pending || [];
    var i = 0;
    function next() {
      if (i >= pending.length) return Promise.resolve({ metas: metas, mediaFailed: mediaFailed });
      var d = pending[i]; i += 1;
      if (metas.some(function (m) { return m.id === d.uid; })) return next(); /* already uploaded on an earlier retry */
      return Promise.all([
        idbOp('readonly', function (s) { return s.get(blobKey(entry.id, d.uid)); }),
        d.hasThumb
          ? idbOp('readonly', function (s) { return s.get(blobKey(entry.id, d.uid, true)); })
          : Promise.resolve(null)
      ]).then(function (blobs) {
        if (!blobs[0]) { mediaFailed = true; return next(); } /* blob lost: flag, don't drop order */
        var item = { uid: d.uid, kind: d.kind, label: d.label, mime: d.mime,
                     bytes: d.bytes, width: d.width, height: d.height,
                     duration_s: d.duration_s, blob: blobs[0],
                     thumbBlob: blobs[1] || null, hasThumb: !!blobs[1] };
        return uploadItem(entry.id, item).then(function (meta) {
          metas.push(meta); return next();
        }, function (err) {
          if (err && err.net) throw err;
          mediaFailed = true; return next();
        });
      }, function () { mediaFailed = true; return next(); });
    }
    return next();
  }

  /* ---------------- photo compression (browser) ---------------- */

  function decodeImage(file) {
    if (global.createImageBitmap) {
      return global.createImageBitmap(file, { imageOrientation: 'from-image' })
        .then(function (bmp) {
          return { source: bmp, width: bmp.width, height: bmp.height,
                   close: function () { if (bmp.close) bmp.close(); } };
        })
        .catch(function () { return decodeViaImg(file); });
    }
    return decodeViaImg(file);
  }
  function decodeViaImg(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        /* Modern browsers apply EXIF orientation to <img> by default,
           so naturalWidth/Height and drawImage are already upright. */
        resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight,
                  close: function () { URL.revokeObjectURL(url); } });
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('decode')); };
      img.src = url;
    });
  }

  function drawToCanvas(source, w, h) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var cx = c.getContext('2d');
    cx.fillStyle = '#fff'; cx.fillRect(0, 0, w, h);
    cx.drawImage(source, 0, 0, w, h);
    return c;
  }
  function canvasBlob(canvas, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (b) {
        b ? resolve(b) : reject(new Error('encode'));
      }, 'image/jpeg', quality);
    });
  }

  /* Long edge 1600, JPEG 0.8 (~300 KB typical); if >450 KB step quality
     down, then shrink dimensions. Canvas re-encode strips EXIF/GPS. */
  function compressPhoto(file) {
    return decodeImage(file).then(function (dec) {
      var dims = computeScale(dec.width, dec.height, PHOTO_LONG_EDGE);
      var canvas = drawToCanvas(dec.source, dims.width, dims.height);
      var qualities = [PHOTO_QUALITY, 0.7, 0.6, 0.5, 0.42, 0.35];
      return iterativeEncode(function (q) { return canvasBlob(canvas, q); },
                             qualities, PHOTO_MAX_BYTES)
        .then(function (res) {
          if (res.blob.size <= PHOTO_MAX_BYTES || dims.width <= 1024) return { res: res, dims: dims };
          var smaller = computeScale(dims.width, dims.height, 1280);
          var c2 = drawToCanvas(dec.source, smaller.width, smaller.height);
          return iterativeEncode(function (q) { return canvasBlob(c2, q); },
                                 [0.65, 0.55, 0.45], PHOTO_MAX_BYTES)
            .then(function (res2) {
              return res2.blob.size < res.blob.size
                ? { res: res2, dims: smaller } : { res: res, dims: dims };
            });
        })
        .then(function (out) {
          var td = computeScale(dec.width, dec.height, THUMB_LONG_EDGE);
          var tc = drawToCanvas(dec.source, td.width, td.height);
          return iterativeEncode(function (q) { return canvasBlob(tc, q); },
                                 [0.72, 0.55, 0.4], THUMB_MAX_BYTES - 1)
            .then(function (tr) { return tr.blob; })
            .then(function (thumb) {
            dec.close();
            return { blob: out.res.blob, thumbBlob: thumb,
                     width: out.dims.width, height: out.dims.height };
          });
        })
        .catch(function (e) { dec.close(); throw e; });
    });
  }

  /* ---------------- video probe + poster frame ---------------- */

  function probeVideo(file, mime) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'metadata';
      var done = false;
      var timer = setTimeout(function () { finish(null); }, 15000);
      function finish(thumbBlob) {
        if (done) return; done = true; clearTimeout(timer);
        var meta = { mime: mime, bytes: file.size,
                     duration_s: isFinite(v.duration) ? v.duration : 0,
                     width: v.videoWidth || 0, height: v.videoHeight || 0,
                     thumbBlob: thumbBlob || null };
        URL.revokeObjectURL(url);
        resolve(meta);
      }
      v.onerror = function () {
        if (done) return; done = true; clearTimeout(timer);
        URL.revokeObjectURL(url);
        reject(new Error('This video cannot be read on this phone. / ይህ ቪዲዮ በዚህ ስልክ አይነበብም።'));
      };
      v.onloadedmetadata = function () {
        var bad = validateVideoMeta({ mime: mime, bytes: file.size,
                                      duration_s: v.duration || 0 });
        if (bad) { /* still resolve meta; caller shows message, no poster needed */
          finish(null); return;
        }
        try { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); }
        catch (e) { finish(null); }
      };
      v.onseeked = function () {
        try {
          var td = computeScale(v.videoWidth, v.videoHeight, THUMB_LONG_EDGE);
          var c = drawToCanvas(v, td.width, td.height);
          iterativeEncode(function (q) { return canvasBlob(c, q); },
                          [0.72, 0.55, 0.4], THUMB_MAX_BYTES - 1)
            .then(function (tr) { finish(tr.blob); }, function () { finish(null); });
        } catch (e) { finish(null); }
      };
      v.src = url;
    });
  }

  /* ---------------- adding files ---------------- */

  function countKind(kind) {
    return items.filter(function (i) { return i.kind === kind; }).length;
  }

  function addFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    var chain = Promise.resolve();
    files.forEach(function (file) {
      chain = chain.then(function () { return addOne(file); });
    });
    return chain.then(function () { renumber(items); render(); });
  }

  function addOne(file) {
    var isImage = /^image\//.test(file.type || '') ||
                  /\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(file.name || '');
    var mime = videoMime(file);
    if (isImage && !mime) {
      if (countKind('photo') >= MAX_PHOTOS) {
        ui.toast('Max 5 photos. / ቢበዛ 5 ፎቶ።');
        return Promise.resolve();
      }
      ui.toast('Compressing photo… / ፎቶው እየተጨመቀ ነው…');
      return compressPhoto(file).then(function (out) {
        items.push({ uid: uid(), kind: 'photo', label: '', blob: out.blob,
                     thumbBlob: out.thumbBlob, mime: 'image/jpeg',
                     bytes: out.blob.size, width: out.width, height: out.height,
                     duration_s: 0, url: URL.createObjectURL(out.blob),
                     thumbUrl: URL.createObjectURL(out.thumbBlob) });
      }, function () {
        ui.box('Photo not added',
               'This photo could not be read (HEIC photos may need converting). ' +
               'Please take the photo again or choose another. / ' +
               'ይህ ፎቶ አልተነበበም። እባክዎ እንደገና ይถ่ายሉ ወይም ሌላ ይምረጡ።', 'OK');
      });
    }
    if (mime || /^video\//.test(file.type || '')) {
      if (countKind('video') >= MAX_VIDEOS) {
        ui.toast('Max 2 videos. / ቢበዛ 2 ቪዲዮ።');
        return Promise.resolve();
      }
      var pre = validateVideoMeta({ mime: mime, bytes: file.size, duration_s: 0 });
      if (pre) { ui.box('Video not added', pre.message, 'OK'); return Promise.resolve(); }
      return probeVideo(file, mime).then(function (meta) {
        var bad = validateVideoMeta(meta);
        if (bad) { ui.box('Video not added', bad.message, 'OK'); return; }
        items.push({ uid: uid(), kind: 'video', label: '', blob: file,
                     thumbBlob: meta.thumbBlob, mime: mime, bytes: file.size,
                     width: meta.width, height: meta.height,
                     duration_s: meta.duration_s,
                     url: URL.createObjectURL(file),
                     thumbUrl: meta.thumbBlob ? URL.createObjectURL(meta.thumbBlob) : '' });
      }, function (e) { ui.box('Video not added', e.message, 'OK'); });
    }
    ui.toast('Only photos and videos can be attached. / ፎቶ እና ቪዲዮ ብቻ ማያያዝ ይቻላል።');
    return Promise.resolve();
  }

  function removeItem(itemUid) {
    var idx = items.findIndex(function (i) { return i.uid === itemUid; });
    if (idx < 0) return;
    var it = items[idx];
    if (it.url) URL.revokeObjectURL(it.url);
    if (it.thumbUrl) URL.revokeObjectURL(it.thumbUrl);
    items.splice(idx, 1);
    renumber(items); render();
  }

  function clear() {
    items.forEach(function (it) {
      if (it.url) URL.revokeObjectURL(it.url);
      if (it.thumbUrl) URL.revokeObjectURL(it.thumbUrl);
    });
    items = [];
    render();
  }

  /* ---------------- UI: menu, thumbnails, preview ---------------- */

  var els = {};
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function render() {
    if (!els.strip) return;
    els.strip.innerHTML = '';
    items.forEach(function (it) {
      var cell = el('div', 'att-item');
      var btn = el('button', 'att-thumb');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Preview ' + it.label);
      if (it.thumbUrl) {
        var img = el('img'); img.src = it.thumbUrl; img.alt = it.label;
        btn.appendChild(img);
      } else {
        btn.appendChild(el('span', 'att-ph', it.kind === 'video' ? '🎬' : '🖼️'));
      }
      if (it.kind === 'video') btn.appendChild(el('span', 'att-play', '▶'));
      btn.onclick = function () { preview(it); };
      var rm = el('button', 'att-rm', '✕');
      rm.type = 'button';
      rm.setAttribute('aria-label', 'Remove ' + it.label);
      rm.onclick = function () { if (!busy) removeItem(it.uid); };
      var lab = el('div', 'att-label',
                   (it.kind === 'photo' ? '🖼️ ' : '🎬 ') + it.label +
                   (it.kind === 'video' && it.duration_s
                     ? ' · ' + Math.round(it.duration_s) + 's' : ''));
      cell.appendChild(btn); cell.appendChild(rm); cell.appendChild(lab);
      els.strip.appendChild(cell);
    });
    if (els.count) {
      els.count.textContent = items.length
        ? items.length + ' attached (' + countKind('photo') + '/5 photos, ' +
          countKind('video') + '/2 videos)'
        : '';
    }
  }

  function preview(it) {
    closePreview();
    var ov = el('div', 'att-prev');
    ov.id = 'attPrev';
    var head = el('div', 'att-prev-head');
    head.appendChild(el('b', null,
      (it.kind === 'photo' ? '🖼️ ' : '🎬 ') + it.label));
    var x = el('button', 'att-prev-x', '✕ Close');
    x.type = 'button'; x.onclick = closePreview;
    head.appendChild(x);
    ov.appendChild(head);
    if (it.kind === 'photo') {
      var img = el('img', 'att-prev-img'); img.src = it.url; img.alt = it.label;
      ov.appendChild(img);
    } else {
      var v = el('video', 'att-prev-vid');
      v.src = it.url; v.controls = true; v.autoplay = true; v.playsInline = true;
      ov.appendChild(v);
    }
    ov.onclick = function (e) { if (e.target === ov) closePreview(); };
    document.body.appendChild(ov);
  }
  function closePreview() {
    var ov = document.getElementById('attPrev');
    if (ov) ov.remove();
  }

  function makeInput(accept, capture, multiple) {
    var i = document.createElement('input');
    i.type = 'file'; i.accept = accept; i.hidden = true;
    if (capture) i.setAttribute('capture', capture);
    if (multiple) i.multiple = true;
    i.onchange = function () {
      /* Copy the FileList BEFORE clearing the input: i.files is live and
         setting i.value='' empties it, which silently dropped selections
         from the Files app (found in Yidnekachew's test video). */
      var files = Array.prototype.slice.call(i.files || []);
      i.value = '';
      closeMenu();
      if (files.length) {
        ui.toast('Attaching ' + files.length + ' file(s)… / እየተያያዘ ነው…');
        addFiles(files).then(function () {
          if (items.length) ui.toast('✅ ' + items.length + ' attached: ' +
            items.map(function (it) { return it.label; }).join(', '));
        });
      }
    };
    document.body.appendChild(i);
    return i;
  }

  function openMenu() {
    if (busy) return;
    closeMenu();
    var ov = el('div', 'att-menu-ov');
    ov.id = 'attMenu';
    var sheet = el('div', 'att-menu');
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-label', 'Attach photo or video');
    sheet.appendChild(el('div', 'att-menu-title', '📎 Attach photo / video'));
    sheet.appendChild(el('p', 'att-warn', WARN));
    var grid = el('div', 'att-grid');
    [
      ['📷', 'Camera', els.inCamera],
      ['🖼️', 'Photos', els.inPhotos],
      ['🎬', 'Videos', els.inVideos],
      ['📁', 'Files', els.inFiles]
    ].forEach(function (opt) {
      var b = el('button', 'att-opt');
      b.type = 'button';
      b.appendChild(el('span', 'att-opt-ic', opt[0]));
      b.appendChild(el('span', null, opt[1]));
      b.onclick = function () { opt[2].click(); };
      grid.appendChild(b);
    });
    sheet.appendChild(grid);
    sheet.appendChild(el('p', 'att-limits', LIMITS));
    var cancel = el('button', 'att-cancel', 'Cancel');
    cancel.type = 'button'; cancel.onclick = closeMenu;
    sheet.appendChild(cancel);
    ov.appendChild(sheet);
    ov.onclick = function (e) { if (e.target === ov) closeMenu(); };
    document.body.appendChild(ov);
  }
  function closeMenu() {
    var ov = document.getElementById('attMenu');
    if (ov) ov.remove();
  }

  function init(callbacks) {
    ui = callbacks || ui;
    els.strip = document.getElementById('attStrip');
    els.count = document.getElementById('attCount');
    els.inCamera = makeInput('image/*', 'environment', false);
    els.inPhotos = makeInput('image/*', null, true);
    els.inVideos = makeInput('video/mp4,video/quicktime,video/webm', null, true);
    els.inFiles = makeInput('image/*,video/mp4,video/quicktime,video/webm', null, true);
    var btn = document.getElementById('attachBtn');
    if (btn) btn.onclick = openMenu;
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { closeMenu(); closePreview(); }
    });
    render();
  }

  var api = {
    init: init,
    count: function () { return items.length; },
    clear: clear,
    setBusy: function (b) { busy = !!b; },
    descriptors: descriptors,
    storeQueued: storeQueued,
    deleteQueued: deleteQueued,
    retryEntry: retryEntry,
    uploadAll: uploadAll,
    authHeaders: authHeaders,
    docFields: docFields,
    newClientOrderId: newClientOrderId,
    WARN: WARN, LIMITS: LIMITS,
    _test: {
      computeScale: computeScale, iterativeEncode: iterativeEncode,
      validateVideoMeta: validateVideoMeta, videoMime: videoMime,
      renumber: renumber, fsValue: fsValue,
      attachmentMeta: attachmentMeta, docFields: docFields,
      cloudinaryConfig: cloudinaryConfig,
      cloudinaryConfigError: cloudinaryConfigError,
      cloudinaryEndpoint: cloudinaryEndpoint,
      cloudinaryFolder: cloudinaryFolder, makePublicId: makePublicId,
      cloudinaryThumbUrl: cloudinaryThumbUrl,
      buildCloudinaryFormData: buildCloudinaryFormData,
      parseCloudinaryResponse: parseCloudinaryResponse,
      uploadItem: uploadItem,
      setItems: function (list) { items = list || []; renumber(items); },
      MAX_PHOTOS: MAX_PHOTOS, MAX_VIDEOS: MAX_VIDEOS
    }
  };

  global.WOMedia = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
