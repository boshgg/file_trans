'use strict';

const { createHash, webcrypto } = require('node:crypto');
const { File } = require('node:buffer');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const script = new vm.Script(fs.readFileSync(path.join(__dirname, '../web/transfers.js'), 'utf8'));
const id = 'abcdef1234567890'.repeat(2);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fixture() {
  const elements = new Map();
  const element = () => ({
    value: '',
    dataset: {},
    classList: { add() {}, remove() {} },
    style: {},
    addEventListener() {},
    append() {},
    replaceChildren() {},
    setAttribute() {},
  });
  const storage = Object.create({
    getItem(key) {
      return this[key];
    },
    setItem(key, value) {
      this[key] = value;
    },
    removeItem(key) {
      delete this[key];
    },
  });
  const context = vm.createContext({
    state: {
      authenticated: true,
      queue: [],
      files: [],
      config: { chunk_size: 4, max_file_size: 1024, upload_ttl: 1200 },
    },
    busyStates: new Set(['queued', 'uploading', 'retrying', 'finishing']),
    AbortController,
    DOMException,
    crypto: webcrypto,
    clearTimeout,
    setTimeout: (fn) => setTimeout(fn, 0),
    window: element(),
    document: { ...element(), createTextNode: String },
    navigator: { onLine: true },
    node: element,
    icon: element,
    formatBytes: String,
    toast() {},
    loadFiles() {},
    localStorage: storage,
    $(name) {
      if (!elements.has(name)) elements.set(name, element());
      return elements.get(name);
    },
    jsonRequest: (method, body) => ({ method, body }),
    ApiError: class extends Error {
      constructor(message, status = 0) {
        super(message);
        this.status = status;
      }
    },
  });
  script.runInContext(context);
  return context;
}

test('incremental prefix hashing agrees with SHA-256 across padding and slice boundaries', async () => {
  const { sha256Prefix } = fixture();
  const step = 1024 * 1024;
  const bytes = Buffer.alloc(step * 2 + 57);
  for (let i = 0; i < bytes.length; ++i) bytes[i] = i % 251;
  const file = new File([bytes], 'sample');
  for (const length of [0, 1, 55, 56, 63, 64, 65, step - 1, step, step + 1, bytes.length]) {
    const result = await sha256Prefix(file, length, new AbortController().signal, () => {});
    assert.equal(result, digest(bytes.subarray(0, length)));
  }
});

test('reselecting a different prefix cannot append, even with the same name, size and modification time', async () => {
  const c = fixture();
  const file = (bytes) => new File([bytes], 'a.txt', { lastModified: 42 });
  c.rememberUpload({ uploadId: id, name: 'a.txt', size: 8, lastModified: 42, offset: 4 });
  c.restoreUploads();
  const item = c.state.queue[0];
  const sent = [];
  c.api = async (route) =>
    route.endsWith('/complete')
      ? { file: { id } }
      : { id, original_name: 'a.txt', size: 8, offset: 4, prefix_sha256: digest('abcd') };
  c.uploadChunk = async (entry, chunk) => {
    sent.push(await chunk.text());
    return { offset: entry.offset + chunk.size };
  };
  c.state.processing = true;
  c.queueFiles([file('abcd1234'.toUpperCase())]);
  c.state.processing = false;
  await c.processQueue();
  assert.equal(item.status, 'reselect');
  assert.deepEqual(sent, []);
  c.state.processing = true;
  c.queueFiles([file('abcd1234')]);
  c.state.processing = false;
  await c.processQueue();
  assert.deepEqual(sent, ['1234']);
  assert.equal(item.status, 'done');
  assert.equal(item.file, null);
  assert.equal(Object.keys(c.localStorage).length, 0);
});

test('lost create, lost chunk reply, failed offset lookup and lost completion do not duplicate a transfer', async () => {
  const c = fixture();
  const requestIds = [],
    writes = [];
  let lookups = 0,
    completed = false;
  c.api = async (route, options) => {
    if (route === '/api/uploads') {
      requestIds.push(options.body.request_id);
      if (requestIds.length === 1) throw new c.ApiError('lost create reply');
      return { id, size: 8, offset: 0 };
    }
    if (route.endsWith('/complete')) {
      completed = true;
      throw new c.ApiError('lost completion reply');
    }
    if (++lookups === 1) throw new c.ApiError('lookup failed');
    return {
      id,
      size: 8,
      original_name: 'a.txt',
      offset: completed ? 8 : 4,
      completed,
      prefix_sha256: digest('abcd'),
    };
  };
  c.uploadChunk = async (entry, chunk) => {
    writes.push(await chunk.text());
    if (writes.length === 1) throw new c.ApiError('lost reply');
    return { offset: entry.offset + chunk.size };
  };
  c.state.processing = true;
  c.queueFiles([new File(['abcdefgh'], 'a.txt')]);
  c.state.processing = false;
  await c.processQueue();
  assert.equal(c.state.queue[0].status, 'done');
  assert.equal(requestIds.length, 2);
  assert.equal(requestIds[0], requestIds[1]);
  assert.deepEqual(writes, ['abcd', 'efgh']);
  assert.equal(lookups, 3);
});

test('late creation after cancellation releases its reservation without reviving the row', async () => {
  const c = fixture();
  const requests = [];
  let respond;
  c.api = (route, options) => {
    requests.push(options.method + ' ' + route);
    if (options.method === 'POST')
      return new Promise((resolve) => {
        respond = resolve;
      });
    return Promise.resolve();
  };
  c.state.processing = true;
  c.queueFiles([new File(['abc'], 'a')]);
  c.state.processing = false;
  const running = c.processQueue();
  const item = c.state.queue[0];
  c.cancelUpload(item);
  respond({ id, size: 3, offset: 0 });
  await running;
  assert.deepEqual(requests, ['POST /api/uploads', 'DELETE /api/uploads/' + id]);
  assert.equal(item.status, 'cancelled');
  assert.equal(Object.keys(c.localStorage).length, 0);
});

test('expired or malformed storage cannot initiate requests or inject upload paths', () => {
  const c = fixture();
  const record = { name: 'abc', size: 2, offset: 0, lastModified: 42 };
  c.localStorage['fileHub.pending.v1.../../'] = JSON.stringify({ ...record, time: Date.now() });
  c.localStorage['fileHub.pending.v1.' + id] = JSON.stringify({ ...record, time: Date.now() - 1300000 });
  c.localStorage['fileHub.pending.v1.' + '0'.repeat(32)] = 'invalid json';
  c.restoreUploads();
  assert.equal(c.state.queue.length, 0);
  assert.equal(Object.keys(c.localStorage).length, 0);
});

test('pause stops an in-flight chunk and logout clears references and saved transfer metadata', async () => {
  const c = fixture();
  c.api = async () => ({ id, size: 8, offset: 0 });
  let started;
  const uploading = new Promise((resolve) => {
    started = resolve;
  });
  c.uploadChunk = (_item, _chunk, signal) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      started();
    });
  c.state.processing = true;
  c.queueFiles([new File(['abcdefgh'], 'a')]);
  c.state.processing = false;
  const running = c.processQueue();
  await uploading;
  c.pauseAllTransfers();
  await running;
  const item = c.state.queue[0];
  assert.equal(item.status, 'paused');
  assert.equal(item.offset, 0);
  assert.equal(Object.keys(c.localStorage).length, 1);
  c.resetTransfers();
  assert.equal(item.file, null);
  assert.equal(c.state.queue.length, 0);
  assert.equal(Object.keys(c.localStorage).length, 0);
});

test('LAN transfer still attempts a request offline and resumes when the network returns', async () => {
  const c = fixture();
  c.navigator.onLine = false;
  const attempts = [];
  c.api = async (route, options) => {
    if (route.endsWith('/complete')) return { file: { id } };
    attempts.push(options.body.request_id);
    if (!c.navigator.onLine) throw new c.ApiError('offline');
    return { id, size: 0, offset: 0 };
  };
  c.state.processing = true;
  c.queueFiles([new File([''], 'empty')]);
  c.state.processing = false;
  await c.processQueue();
  assert.equal(c.state.queue[0].status, 'offline');
  c.navigator.onLine = true;
  c.resumeOnline();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(c.state.queue[0].status, 'done');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
});

test('logout waits for late creation and releases paused tasks without deleting completed files', async () => {
  const c = fixture();
  const cancelled = [];
  let respond;
  c.api = async (route, options) => {
    if (options.method === 'POST')
      return new Promise((resolve) => {
        respond = resolve;
      });
    cancelled.push(route);
  };
  const pausedId = 'a'.repeat(32);
  c.addQueueItem({ name: 'paused', uploadId: pausedId, size: 25, status: 'paused' });
  c.addQueueItem({ name: 'finished', uploadId: 'b'.repeat(32), size: 18, status: 'done' });
  c.queueFiles([new File(['abc'], 'uploading')]);
  const exiting = c.cancelBeforeLogout();
  respond({ id, size: 3, offset: 0 });
  assert.equal(await exiting, true);
  assert.deepEqual(cancelled, ['/api/uploads/' + pausedId, '/api/uploads/' + id]);
  assert.equal(c.state.queue[1].status, 'done');
  assert.equal(Object.keys(c.localStorage).length, 0);
});
