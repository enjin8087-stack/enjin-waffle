import { SINGULARITY_CONFIG } from '../../config.js';

function resolveEngineUrl() {
  if (typeof window !== 'undefined') {
    if (window.SINGULARITY_DESKTOP?.engineUrl) {
      return window.SINGULARITY_DESKTOP.engineUrl;
    }
    const paramUrl = new URLSearchParams(window.location.search).get('engineUrl');
    if (paramUrl) {
      return paramUrl.replace(/\/+$/, '');
    }
  }
  return `http://127.0.0.1:${SINGULARITY_CONFIG.enginePort}`;
}

const ENGINE_URL = resolveEngineUrl();

async function request(path, method = 'GET', body = null) {
  const options = {
    method,
    headers: { 'Content-Type': 'application/json' }
  };
  if (body !== null) {
    options.body = JSON.stringify(body);
  }
  const res = await fetch(`${ENGINE_URL}${path}`, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !data.error) {
    data.error = `Request failed (${res.status})`;
  }
  return { ok: res.ok, status: res.status, data };
}

export const engineClient = {
  baseUrl: ENGINE_URL,

  subscribe(onEvent, onConnectionChange) {
    let source = null;
    let reconnectTimer = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      if (source) {
        try { source.close(); } catch {}
      }
      source = new EventSource(`${ENGINE_URL}/events`);
      source.onopen = () => {
        if (!closed) onConnectionChange(true);
      };
      source.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(evt.data);
          onEvent(parsed);
        } catch {}
      };
      source.onerror = () => {
        if (closed) return;
        onConnectionChange(false);
        try { source.close(); } catch {}
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(connect, 1500);
      };
    };

    connect();
    return () => {
      closed = true;
      clearTimeout(reconnectTimer);
      if (source) {
        try { source.close(); } catch {}
      }
    };
  },

  login(credentials) {
    return request('/login', 'POST', credentials);
  },

  logout() {
    return request('/logout', 'POST', {});
  },

  start() {
    return request('/start', 'POST', {});
  },

  stop() {
    return request('/stop', 'POST', {});
  },

  updateFilter(filter) {
    return request('/filter', 'POST', filter);
  },

  resetWins() {
    return request('/reset-wins', 'POST', {});
  }
};
