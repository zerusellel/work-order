/* =====================================================================
   CLOUDINARY — photo/video storage (Free plan, unsigned upload)
   Fill in these TWO values only. Until they are replaced, photo/video
   upload fails with a clear "not configured" message and the work-order
   text is still sent (media_failed) — the order is never lost.

   1) CLOUDINARY_CLOUD_NAME
      cloudinary.com -> sign up / log in (free) -> Dashboard (home page)
      shows "Cloud name" (e.g. dxxxxxxxx). Copy it exactly.

   2) CLOUDINARY_UPLOAD_PRESET
      Cloudinary Dashboard -> Settings (gear) -> Upload -> Upload presets
      -> "Add upload preset" -> Signing mode: UNSIGNED -> Save.
      Copy the preset name (e.g. work_orders_unsigned).
      In that preset it is good to also restrict: allowed formats
      jpg,mp4,mov,webm and a max file size, if your plan shows those
      options. Never put the Cloudinary API secret in this file — an
      unsigned preset needs no secret and none must be shipped to phones.
   ===================================================================== */
var CLOUDINARY_CLOUD_NAME = "b4zoww3g";
var CLOUDINARY_UPLOAD_PRESET = "tgh_work_orders";
window.CLOUDINARY = {
  CLOUDINARY_CLOUD_NAME: CLOUDINARY_CLOUD_NAME,
  CLOUDINARY_UPLOAD_PRESET: CLOUDINARY_UPLOAD_PRESET,
  cloudName: CLOUDINARY_CLOUD_NAME,
  uploadPreset: CLOUDINARY_UPLOAD_PRESET
};

/* Firebase config for the ICU work-order form (Firestore + anonymous auth
   only — media files go to Cloudinary above, not to Firebase).
   projectId/apiKey: unchanged from the original repo config.
   USE_ANONYMOUS_AUTH: true = sign in anonymously (REST) and send the token
     to Firestore. If Anonymous auth is not yet enabled in the console, the
     form falls back to the old unauthenticated behaviour, so this is safe
     to leave true while rules are being tightened. */
window.FB = {
  projectId: "hospitalworkorder-2cf2c",
  apiKey: "AIzaSyAFlOvgYRA-RRnqkJcDJigWzmGI9J5zWho",
  USE_ANONYMOUS_AUTH: true
};
