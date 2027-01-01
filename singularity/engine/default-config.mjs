// =============================================================================
// SINGULARITY ENGINE — OTA TUNING DEFAULTS
// =============================================================================
// Delivered inside engine/ so OTA bundle updates always ship the latest
// anti-collision and timing defaults without overwriting the user's config.js.
// =============================================================================

export const ENGINE_TUNING_DEFAULTS = Object.freeze({
  reprobeDelayMs: 145,
  reprobeJitterMaxMs: 16,
  humanJitterEnabled: true,
  jitterMinMs: 15,
  jitterMaxMs: 45,
  dualWebSocketEnabled: false,
  h2PoolSize: 2,
  minClaimSpacingMs: 100,
  maxClaimsPerMinute: 45
});
