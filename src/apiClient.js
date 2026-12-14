/**
 * Real-time REST + WebSocket API Client for Remote Administration System.
 *
 * Zero mock data. Connects directly to FastAPI REST endpoints and subscribes
 * to live RHEL 7.9 Go-agent heartbeats, metrics, and execution events via WebSocket.
 */

(function attachApiClient(global) {
  'use strict';

  const STORAGE_KEY = 'ras_backend_config_v2';

  const pageUrl = new URL(global.location.href);
  const serverUrl = pageUrl.protocol === 'file:'
    ? new URL('http://localhost:8000')
    : pageUrl;
  const wsProtocol = serverUrl.protocol === 'https:' ? 'wss:' : 'ws:';

  const DEFAULT_CONFIG = {
    apiBaseUrl: `${serverUrl.origin}/api`,
    wsUrl: `${wsProtocol}//${serverUrl.host}/ws/admin`,
    autoReconnect: true,
    theme: 'dark' // 'dark' (Netdata telemetry) | 'light' (ONGC clean)
  };

  function loadConfig() {
    try {
      const raw = global.localStorage ? global.localStorage.getItem(STORAGE_KEY) : null;
      if (!raw) {
        return Object.assign({}, DEFAULT_CONFIG);
      }
      const parsed = JSON.parse(raw);
      return {
        apiBaseUrl: (parsed.apiBaseUrl || DEFAULT_CONFIG.apiBaseUrl).replace(/\/+$/, ''),
        wsUrl: (parsed.wsUrl || DEFAULT_CONFIG.wsUrl).replace(/\/+$/, ''),
        autoReconnect: parsed.autoReconnect !== false,
        theme: parsed.theme === 'light' ? 'light' : 'dark'
      };
    } catch (_) {
      return Object.assign({}, DEFAULT_CONFIG);
    }
  }

  function saveConfig(config) {
    try {
      if (global.localStorage) {
        global.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
      }
    } catch (_) {
      // Ignore storage restrictions
    }
  }

  class ApiError extends Error {
    constructor(message, status, details) {
      super(message);
      this.name = 'ApiError';
      this.status = status || 0;
      this.details = details || null;
    }
  }

  class RemoteAdminApiClient {
    constructor() {
      this.config = loadConfig();
      this.ws = null;
      this.wsReconnectTimer = null;
      this.wsRetryAttempt = 0;
      this.wsHandlers = {};
      this.wsState = 'disconnected';
    }

    getConfig() {
      return Object.assign({}, this.config);
    }

    updateConfig(partial) {
      const nextApi =
        partial.apiBaseUrl !== undefined
          ? String(partial.apiBaseUrl).trim().replace(/\/+$/, '')
          : this.config.apiBaseUrl;
      const nextWs =
        partial.wsUrl !== undefined
          ? String(partial.wsUrl).trim().replace(/\/+$/, '')
          : this.config.wsUrl;

      this.config = {
        apiBaseUrl: nextApi || DEFAULT_CONFIG.apiBaseUrl,
        wsUrl: nextWs || DEFAULT_CONFIG.wsUrl,
        autoReconnect:
          typeof partial.autoReconnect === 'boolean'
            ? partial.autoReconnect
            : this.config.autoReconnect,
        theme:
          partial.theme === 'light' || partial.theme === 'dark'
            ? partial.theme
            : this.config.theme
      };
      saveConfig(this.config);
      return this.getConfig();
    }

    resetConfig() {
      this.config = Object.assign({}, DEFAULT_CONFIG);
      saveConfig(this.config);
      return this.getConfig();
    }

    async request(path, options = {}) {
      const url = `${this.config.apiBaseUrl}${path}`;
      const fetchOptions = Object.assign(
        {
          credentials: 'include',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json'
          }
        },
        options
      );

      let response;
      try {
        response = await fetch(url, fetchOptions);
      } catch (networkErr) {
        throw new ApiError(
          `Backend unreachable at ${this.config.apiBaseUrl}. Ensure FastAPI is running with CORS enabled.`,
          0,
          networkErr.message
        );
      }

      const contentType = response.headers.get('content-type') || '';
      const body = contentType.includes('application/json')
        ? await response.json().catch(() => null)
        : await response.text().catch(() => null);

      if (!response.ok) {
        const msg =
          (body && typeof body === 'object' && (body.detail || body.message)) ||
          `HTTP ${response.status} error`;
        throw new ApiError(msg, response.status, body);
      }

      return body;
    }

    async checkHealth() {
      return this.request('/health', { method: 'GET' });
    }

    async getMe() {
      return this.request('/auth/me', { method: 'GET' });
    }

    async login(username, password) {
      return this.request('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password })
      });
    }

    async logout() {
      return this.request('/auth/logout', { method: 'POST' });
    }

    async getClients() {
      const data = await this.request('/clients', { method: 'GET' });
      return Array.isArray(data) ? data : data && Array.isArray(data.clients) ? data.clients : [];
    }

    async submitRequest({ clientIds, requestText }) {
      return this.request('/requests', {
        method: 'POST',
        body: JSON.stringify({
          client_ids: clientIds,
          client_id: clientIds.length === 1 ? clientIds[0] : undefined,
          request_text: requestText
        })
      });
    }

    async approveRequest(requestId, editedCommand) {
      return this.request(`/requests/${encodeURIComponent(requestId)}/approve`, {
        method: 'POST',
        body: editedCommand ? JSON.stringify({ command: editedCommand }) : undefined
      });
    }

    async cancelRequest(requestId) {
      return this.request(`/requests/${encodeURIComponent(requestId)}/cancel`, {
        method: 'POST'
      });
    }

    async getHistory(filters = {}) {
      const params = new URLSearchParams();
      if (filters.status && filters.status !== 'all') {
        params.set('status', filters.status);
      }
      if (filters.risk && filters.risk !== 'all') {
        params.set('risk_level', filters.risk);
      }
      if (filters.q) {
        params.set('q', filters.q);
      }
      const qs = params.toString();
      const data = await this.request(`/history${qs ? `?${qs}` : ''}`, { method: 'GET' });
      return Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
    }

    async getClientMetrics(clientId, windowSeconds = 3600) {
      return this.request(`/clients/${encodeURIComponent(clientId)}/metrics?window=${windowSeconds}`, {
        method: 'GET'
      });
    }

    async updateClientMeta(clientId, payload) {
      return this.request(`/clients/${encodeURIComponent(clientId)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
    }

    async getGroups() {
      return this.request('/groups', { method: 'GET' });
    }

    async createGroup(payload) {
      return this.request('/groups', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }

    async renameGroup(groupId, name) {
      return this.request(`/groups/${encodeURIComponent(groupId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name })
      });
    }

    async deleteGroup(groupId) {
      return this.request(`/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
    }

    async getAlerts(filters = {}) {
      const params = new URLSearchParams();
      if (filters.status && filters.status !== 'all') params.set('status', filters.status);
      if (filters.severity && filters.severity !== 'all') params.set('severity', filters.severity);
      const qs = params.toString();
      return this.request(`/alerts${qs ? `?${qs}` : ''}`, { method: 'GET' });
    }

    async acknowledgeAlert(alertId) {
      return this.request(`/alerts/${encodeURIComponent(alertId)}/acknowledge`, { method: 'POST' });
    }

    async getSettings() {
      return this.request('/settings', { method: 'GET' });
    }

    async updateSettings(thresholds) {
      return this.request('/settings', {
        method: 'PUT',
        body: JSON.stringify({ thresholds })
      });
    }

    async getUsers() {
      return this.request('/users', { method: 'GET' });
    }

    async createUser(payload) {
      return this.request('/users', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }

    async deleteUser(username) {
      return this.request(`/users/${encodeURIComponent(username)}`, { method: 'DELETE' });
    }

    connectWebSocket(handlers) {
      this.wsHandlers = handlers || {};
      this.disconnectWebSocket(true);

      if (!global.WebSocket) {
        this.setWsState('disconnected', 'WebSocket unsupported');
        return;
      }

      this.setWsState('connecting');
      let socket;
      try {
        socket = new global.WebSocket(this.config.wsUrl);
      } catch (err) {
        this.setWsState('disconnected', err.message);
        this.scheduleWsReconnect();
        return;
      }

      this.ws = socket;

      socket.addEventListener('open', () => {
        this.wsRetryAttempt = 0;
        this.setWsState('connected');
      });

      socket.addEventListener('message', (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (typeof this.wsHandlers.onEvent === 'function') {
            this.wsHandlers.onEvent(payload);
          }
        } catch (_) {
          // Ignore malformed JSON frames
        }
      });

      socket.addEventListener('close', () => {
        this.ws = null;
        this.setWsState('disconnected');
        if (this.config.autoReconnect) {
          this.scheduleWsReconnect();
        }
      });

      socket.addEventListener('error', () => {
        this.setWsState('disconnected');
      });
    }

    disconnectWebSocket(suppressReconnect = false) {
      if (this.wsReconnectTimer) {
        clearTimeout(this.wsReconnectTimer);
        this.wsReconnectTimer = null;
      }
      if (this.ws) {
        const ref = this.ws;
        this.ws = null;
        if (suppressReconnect) {
          ref.onclose = null;
        }
        try {
          ref.close();
        } catch (_) {
          // Ignore close errors
        }
      }
      if (suppressReconnect) {
        this.setWsState('disconnected');
      }
    }

    scheduleWsReconnect() {
      if (this.wsReconnectTimer || !this.config.autoReconnect) {
        return;
      }
      const delayMs = Math.min(15000, 1500 * Math.pow(1.5, this.wsRetryAttempt));
      this.wsRetryAttempt += 1;
      this.wsReconnectTimer = setTimeout(() => {
        this.wsReconnectTimer = null;
        this.connectWebSocket(this.wsHandlers);
      }, delayMs);
    }

    setWsState(state, detail) {
      this.wsState = state;
      if (typeof this.wsHandlers.onStatusChange === 'function') {
        this.wsHandlers.onStatusChange(state, detail);
      }
    }
  }

  global.RAS_API = new RemoteAdminApiClient();
})(window);
