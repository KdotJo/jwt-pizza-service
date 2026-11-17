const { AsyncLocalStorage } = require('async_hooks');
const config = require('./config.js');

// Grafana Loki logging for JWT Pizza. This module is the only place that talks to Loki.
// Logging is best effort: nothing here may throw into a request or crash the process.

const MASK = '*****';
// Object keys whose values are always masked
const SENSITIVE_KEY = /password|passwd|pwd|token|jwt|api[-_]?key|authorization|secret/i;
// "someSensitiveKey": "value" (or a bare number/literal) inside stringified JSON
const SENSITIVE_JSON_FIELD = /("[^"]*(?:password|passwd|pwd|token|jwt|api[-_]?key|authorization|secret)[^"]*"\s*:\s*)("(?:[^"\\]|\\.)*"|[^,}\]\s]+)/gi;
const BEARER = /(Bearer\s+)[^\s"',]+/gi;
const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const BCRYPT_HASH = /\$2[aby]?\$\d{2}\$[./A-Za-z0-9]{53}/g;

class Logger {
  constructor() {
    // Carries the current request through async calls so DB logs know the user
    this.context = new AsyncLocalStorage();
    this.httpLogger = this.httpLogger.bind(this);
  }

  // Express middleware: logs every request once the response has finished
  httpLogger(req, res, next) {
    let resBody;
    const send = res.send;
    // res.json() goes through res.send(), so this captures both
    res.send = function (body) {
      resBody = body;
      res.send = send;
      return send.apply(this, arguments);
    };
    res.on('finish', () => {
      // req.user is read here, after the auth middleware has run
      this.log(this.statusToLevel(res.statusCode), 'http', {
        authorized: !!req.headers.authorization,
        path: req.originalUrl,
        method: req.method,
        statusCode: res.statusCode,
        reqBody: req.body,
        resBody: parseBody(resBody),
        user: userInfo(req.user),
      });
    });
    this.context.run({ req }, next);
  }

  dbLogger(query, params, user) {
    // The auth table stores token signatures; never log them
    const safeParams = /\bauth\b/i.test(query) && Array.isArray(params) ? params.map((p) => (typeof p === 'string' ? MASK : p)) : params;
    this.log('info', 'db', { query, params: safeParams, user: user !== undefined ? userInfo(user) : this.currentUser() });
  }

  factoryLogger(reqBody, resBody, statusCode, user) {
    this.log(this.statusToLevel(statusCode), 'factory', {
      statusCode: statusCode ?? null,
      reqBody,
      resBody,
      user: user !== undefined ? userInfo(user) : this.currentUser(),
    });
  }

  unhandledErrorLogger(err, req) {
    this.log('error', 'exception', {
      message: err?.message ?? String(err),
      stack: err?.stack,
      statusCode: err?.statusCode ?? 500,
      path: req?.originalUrl ?? null,
      method: req?.method ?? null,
      user: req ? userInfo(req.user) : this.currentUser(),
    });
  }

  currentUser() {
    return userInfo(this.context.getStore()?.req?.user);
  }

  statusToLevel(statusCode) {
    if (!statusCode || statusCode >= 500) return 'error';
    if (statusCode >= 400) return 'warn';
    return 'info';
  }

  log(level, type, fields) {
    try {
      this.sendToGrafana(this.buildPayload(level, type, this.sanitize(fields)));
    } catch (err) {
      console.log('Error building log entry', err.message);
    }
  }

  buildPayload(level, type, fields) {
    return {
      streams: [
        {
          stream: { component: config.logging?.source, level, type },
          values: [[`${Date.now()}000000`, JSON.stringify(fields)]],
        },
      ],
    };
  }

  // Recursively masks sensitive keys and scrubs secrets out of every string
  sanitize(value, seen = new WeakSet()) {
    if (typeof value === 'string') return this.sanitizeString(value);
    if (value === null || typeof value !== 'object' || value instanceof Date) return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((v) => this.sanitize(v, seen));
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) && v !== null && v !== undefined ? MASK : this.sanitize(v, seen);
    }
    return out;
  }

  sanitizeString(str) {
    let s = str.replace(SENSITIVE_JSON_FIELD, `$1"${MASK}"`).replace(BEARER, `$1${MASK}`).replace(JWT, MASK).replace(BCRYPT_HASH, MASK);
    for (const secret of secretValues()) {
      s = s.split(secret).join(MASK);
    }
    return s;
  }

  isConfigured() {
    const l = config.logging;
    return !!(l && l.endpointUrl && l.accountId && l.apiKey && !l.endpointUrl.startsWith('<'));
  }

  // No network calls from Jest or without real credentials
  shouldSend() {
    return process.env.NODE_ENV !== 'test' && this.isConfigured();
  }

  // Fire and forget: never awaited by callers, never throws
  sendToGrafana(payload) {
    try {
      if (!this.shouldSend()) return;
      const { endpointUrl, accountId, apiKey } = config.logging;
      fetch(endpointUrl, {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { Authorization: `Bearer ${accountId}:${apiKey}`, 'Content-Type': 'application/json' },
      })
        .then((res) => {
          if (!res.ok) console.log(`Failed to send log to Grafana: ${res.status}`);
        })
        .catch((err) => console.log('Error sending log to Grafana', err.message));
    } catch (err) {
      console.log('Error sending log to Grafana', err.message);
    }
  }
}

function userInfo(user) {
  return user ? { id: user.id, name: user.name, email: user.email, roles: user.roles } : null;
}

// Response bodies arrive as strings or Buffers; log JSON as objects when possible
function parseBody(body) {
  if (Buffer.isBuffer(body)) body = body.toString();
  if (typeof body !== 'string') return body ?? null;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

// Literal secret values from config, scrubbed from any string that contains them
function secretValues() {
  const candidates = [config.jwtSecret, config.factory?.apiKey, config.metrics?.apiKey, config.logging?.apiKey, config.db?.connection?.password];
  return candidates.filter((s) => typeof s === 'string' && s.length >= 6 && !s.startsWith('<'));
}

const logger = new Logger();
logger.Logger = Logger;
module.exports = logger;
