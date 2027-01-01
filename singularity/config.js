// =============================================================================
// SINGULARITY PC — SINGLE RENDER LINK CONFIGURATION
// =============================================================================
// Paste your single Render URL below.
// Its ONLY job is to receive the login token & account name so you know which
// account is logged in. All payouts are accepted locally on this PC (0 server
// stress on Render or the exchange website). Copy-paste this folder to any PC
// and both work identically.
// =============================================================================

export const RENDER_TOKEN_RELAY_URL = 'https://singularity-relay.onrender.com';
export const RENDER_TOKEN_ENDPOINT = '/token';
export const RENDER_RELAY_KEY = '';

export const SINGULARITY_CONFIG = {
  appName: 'Singularity',
  targetOrigin: 'https://welcome.p2p-expert-traders.com',
  uiPort: 5183,
  enginePort: 5184,
  defaultMinAmount: 10000,
  defaultMaxAmount: 100000,
  maxProcessingCap: 3,
  maxSessionWins: 3,
  maxDebounceAttempts: 1,
  reprobeDelayMs: 145,
  reprobeJitterMaxMs: 16,
  minutePaceCooldownEnabled: true,
  minutePaceDurationMs: 60000,
  humanJitterEnabled: true, // Anti-collision Gaussian reflex delay (15-45ms)
  jitterMinMs: 15,
  jitterMaxMs: 45,
  dualWebSocketEnabled: false, // Single primary WS cuts server socket load by 50%
  h2PoolSize: 2, // Warm dual multiplexed HTTP/2 pool per PC
  minClaimSpacingMs: 100,
  maxClaimsPerMinute: 45,
  rateLimitCooldownMs: 30000,
  serverBackoffMs: 20000,
  dnsCacheTtlMs: 300000
};
