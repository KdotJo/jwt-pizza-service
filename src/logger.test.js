const bcrypt = require('bcrypt');
const express = require('express');
const request = require('supertest');
const config = require('./config.js');
const logger = require('./logger.js');

const originalLogging = config.logging;
const originalFactory = config.factory;
const originalEnv = process.env.NODE_ENV;

let payloads;

// Capture what would be sent to Loki instead of sending it
beforeEach(() => {
  config.logging = { source: 'jwt-pizza-service-test', endpointUrl: 'https://logs.example.com/loki/api/v1/push', accountId: '42', apiKey: 'glc_secretloggingkey' };
  payloads = [];
  jest.spyOn(logger, 'sendToGrafana').mockImplementation((p) => payloads.push(p));
});

afterEach(() => {
  config.logging = originalLogging;
  config.factory = originalFactory;
  process.env.NODE_ENV = originalEnv;
  jest.restoreAllMocks();
});

// Stream labels and parsed log fields for each captured payload
function entries() {
  return payloads.map((p) => ({ labels: p.streams[0].stream, fields: JSON.parse(p.streams[0].values[0][1]) }));
}

function testApp() {
  const app = express();
  app.use(logger.httpLogger);
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.headers.authorization) req.user = { id: 7, name: 'pat', email: 'p@jwt.com', roles: [{ role: 'diner' }], isRole: () => true };
    next();
  });
  app.put('/api/auth', (req, res) => res.json({ user: { id: 7 }, token: 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6N30.c2lnbmF0dXJl' }));
  app.get('/text', (req, res) => res.send('plain text'));
  app.get('/missing', (req, res) => res.status(404).json({ message: 'unknown endpoint' }));
  app.get('/db', async (req, res) => {
    await Promise.resolve();
    logger.dbLogger('SELECT * FROM menu', []);
    res.json([]);
  });
  app.get('/boom', () => {
    throw new Error('boom');
  });
  app.use((err, req, res, next) => {
    logger.unhandledErrorLogger(err, req);
    res.status(500).json({ message: err.message });
    next();
  });
  return app;
}

describe('sanitize', () => {
  test('masks sensitive keys recursively', () => {
    const out = logger.sanitize({ email: 'a@jwt.com', password: 'admin', nested: { token: 't', apiKey: 'k', list: [{ jwt: 'j' }] }, Authorization: 'Bearer x', empty: null });
    expect(out).toEqual({ email: 'a@jwt.com', password: '*****', nested: { token: '*****', apiKey: '*****', list: [{ jwt: '*****' }] }, Authorization: '*****', empty: null });
  });

  test('scrubs secrets inside strings', () => {
    const body = '{"email":"a@jwt.com","password":"admin","token":"abc.def","apiKey":12345,"jwt":"x\\"y"}';
    expect(JSON.parse(logger.sanitize(body))).toEqual({ email: 'a@jwt.com', password: '*****', token: '*****', apiKey: '*****', jwt: '*****' });
    expect(logger.sanitize('auth Bearer abc123')).toBe('auth Bearer *****');
    expect(logger.sanitize('jwt eyJhbGciOiJIUzI1NiJ9.eyJpZCI6N30.c2lnbmF0dXJl here')).toBe('jwt ***** here');
    expect(logger.sanitize(`hash ${bcrypt.hashSync('pw', 4)}`)).toBe('hash *****');
  });

  test('scrubs configured secret values and handles cycles', () => {
    config.factory = { ...originalFactory, apiKey: 'factory-secret-key' };
    expect(logger.sanitize('key=factory-secret-key&k2=glc_secretloggingkey')).toBe('key=*****&k2=*****');
    const cyclic = { a: 1 };
    cyclic.self = cyclic;
    expect(logger.sanitize(cyclic)).toEqual({ a: 1, self: '[Circular]' });
    const date = new Date(0);
    expect(logger.sanitize({ when: date, n: 3 })).toEqual({ when: date, n: 3 });
  });
});

test('maps status codes to levels', () => {
  expect(logger.statusToLevel(200)).toBe('info');
  expect(logger.statusToLevel(304)).toBe('info');
  expect(logger.statusToLevel(401)).toBe('warn');
  expect(logger.statusToLevel(500)).toBe('error');
  expect(logger.statusToLevel(undefined)).toBe('error');
});

test('builds a Loki payload', () => {
  const payload = logger.buildPayload('info', 'http', { a: 1 });
  const [stream] = payload.streams;
  expect(stream.stream).toEqual({ component: 'jwt-pizza-service-test', level: 'info', type: 'http' });
  expect(stream.values).toHaveLength(1);
  const [timestamp, line] = stream.values[0];
  expect(timestamp).toMatch(/^\d{19}$/);
  expect(JSON.parse(line)).toEqual({ a: 1 });
});

describe('httpLogger', () => {
  test('logs request, sanitized bodies and user', async () => {
    await request(testApp()).put('/api/auth').set('Authorization', 'Bearer abc').send({ email: 'p@jwt.com', password: 'secret' });
    const [{ labels, fields }] = entries();
    expect(labels).toEqual({ component: 'jwt-pizza-service-test', level: 'info', type: 'http' });
    expect(fields).toEqual({
      authorized: true,
      path: '/api/auth',
      method: 'PUT',
      statusCode: 200,
      reqBody: { email: 'p@jwt.com', password: '*****' },
      resBody: { user: { id: 7 }, token: '*****' },
      user: { id: 7, name: 'pat', email: 'p@jwt.com', roles: [{ role: 'diner' }] },
    });
  });

  test('logs unauthenticated, non-JSON and 4xx responses', async () => {
    const app = testApp();
    await request(app).get('/text');
    await request(app).get('/missing');
    const [text, missing] = entries();
    expect(text.fields).toMatchObject({ authorized: false, user: null, resBody: 'plain text', statusCode: 200 });
    expect(missing.labels.level).toBe('warn');
    expect(missing.fields.resBody).toEqual({ message: 'unknown endpoint' });
  });

  test('db logs inside a request carry the user', async () => {
    await request(testApp()).get('/db').set('Authorization', 'Bearer abc');
    const db = entries().find((e) => e.labels.type === 'db');
    expect(db.fields).toEqual({ query: 'SELECT * FROM menu', params: [], user: { id: 7, name: 'pat', email: 'p@jwt.com', roles: [{ role: 'diner' }] } });
  });

  test('errors are logged as exceptions', async () => {
    await request(testApp()).get('/boom');
    const exception = entries().find((e) => e.labels.type === 'exception');
    expect(exception.labels.level).toBe('error');
    expect(exception.fields).toMatchObject({ message: 'boom', statusCode: 500, path: '/boom', method: 'GET', user: null });
    expect(exception.fields.stack).toContain('Error: boom');
  });
});

describe('dbLogger', () => {
  test('masks auth table parameters', () => {
    logger.dbLogger('INSERT INTO auth (token, userId) VALUES (?, ?)', ['signature', 3]);
    logger.dbLogger('SELECT * FROM user WHERE email=?', ['a@jwt.com'], null);
    const [auth, user] = entries();
    expect(auth.fields).toEqual({ query: 'INSERT INTO auth (token, userId) VALUES (?, ?)', params: ['*****', 3], user: null });
    expect(user.fields.params).toEqual(['a@jwt.com']);
  });
});

test('factoryLogger logs request, response and status', () => {
  logger.factoryLogger({ diner: { id: 1 }, order: { items: [] } }, { reportUrl: 'http://r', jwt: 'abc' }, 200, { id: 1, name: 'd', email: 'd@jwt.com', roles: [] });
  logger.factoryLogger({ order: {} }, { error: 'down' }, undefined);
  const [ok, failed] = entries();
  expect(ok.labels).toMatchObject({ type: 'factory', level: 'info' });
  expect(ok.fields).toEqual({ statusCode: 200, reqBody: { diner: { id: 1 }, order: { items: [] } }, resBody: { reportUrl: 'http://r', jwt: '*****' }, user: { id: 1, name: 'd', email: 'd@jwt.com', roles: [] } });
  expect(failed.labels.level).toBe('error');
  expect(failed.fields).toMatchObject({ statusCode: null, user: null });
});

test('unhandledErrorLogger works without a request', () => {
  logger.unhandledErrorLogger('not an error');
  expect(entries()[0].fields).toMatchObject({ message: 'not an error', statusCode: 500, path: null, method: null, user: null });
});

test('log never throws', () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  logger.sendToGrafana.mockImplementation(() => {
    throw new Error('bad');
  });
  expect(() => logger.factoryLogger({}, {}, 200)).not.toThrow();
  expect(console.log).toHaveBeenCalled();
});

describe('sending', () => {
  beforeEach(() => {
    logger.sendToGrafana.mockRestore();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  test('only sends outside tests with real config', () => {
    expect(logger.shouldSend()).toBe(false);
    process.env.NODE_ENV = 'production';
    expect(logger.shouldSend()).toBe(true);
    config.logging = { ...config.logging, endpointUrl: '<Loki push URL>' };
    expect(logger.shouldSend()).toBe(false);
    config.logging = undefined;
    expect(logger.shouldSend()).toBe(false);
  });

  test('does not call fetch under Jest', () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    logger.sendToGrafana({ streams: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('posts to Loki with bearer auth', async () => {
    jest.spyOn(logger, 'shouldSend').mockReturnValue(true);
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true });
    logger.sendToGrafana({ streams: [] });
    await flush();
    const [url, options] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://logs.example.com/loki/api/v1/push');
    expect(options.method).toBe('POST');
    expect(options.headers).toEqual({ Authorization: 'Bearer 42:glc_secretloggingkey', 'Content-Type': 'application/json' });
    expect(JSON.parse(options.body)).toEqual({ streams: [] });
    expect(console.log).not.toHaveBeenCalled();
  });

  test('logs failures to the console without throwing', async () => {
    jest.spyOn(logger, 'shouldSend').mockReturnValue(true);
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce({ ok: false, status: 401 });
    logger.sendToGrafana({ streams: [] });
    fetchSpy.mockRejectedValueOnce(new Error('network down'));
    logger.sendToGrafana({ streams: [] });
    fetchSpy.mockImplementationOnce(() => {
      throw new Error('sync failure');
    });
    expect(() => logger.sendToGrafana({ streams: [] })).not.toThrow();
    await flush();
    expect(console.log).toHaveBeenCalledWith('Failed to send log to Grafana: 401');
    expect(console.log).toHaveBeenCalledWith('Error sending log to Grafana', 'network down');
    expect(console.log).toHaveBeenCalledWith('Error sending log to Grafana', 'sync failure');
  });
});
