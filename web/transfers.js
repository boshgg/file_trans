'use strict';

// Plain HTTP on the LAN does not always have Web Crypto's digest API. Process
// the committed prefix in 1 MiB slices, without reading a whole large file into RAM.
const sha256Rounds = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function sha256Blocks(bytes, digest, words) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let block = 0; block < bytes.length; block += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15],
        y = words[i - 2];
      const sigma0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const sigma1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      words[i] = words[i - 16] + sigma0 + words[i - 7] + sigma1;
    }
    let a = digest[0],
      b = digest[1],
      c = digest[2],
      d = digest[3];
    let e = digest[4],
      f = digest[5],
      g = digest[6],
      h = digest[7];
    for (let i = 0; i < 64; i++) {
      const sigma0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const sigma1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const temp1 = h + sigma1 + ((e & f) ^ (~e & g)) + sha256Rounds[i] + words[i];
      const temp2 = sigma0 + ((a & b) ^ (a & c) ^ (b & c));
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    digest[0] += a;
    digest[1] += b;
    digest[2] += c;
    digest[3] += d;
    digest[4] += e;
    digest[5] += f;
    digest[6] += g;
    digest[7] += h;
  }
}

async function sha256Prefix(file, length, signal, onProgress) {
  const digest = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  const tail = new Uint8Array(length % 64 < 56 ? 64 : 128);
  const step = 1024 * 1024;
  for (let start = 0; start < length; start += step) {
    const end = Math.min(start + step, length);
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    if (signal.aborted) throw new DOMException('已中止', 'AbortError');
    if (bytes.length !== end - start) throw new Error('文件读取不完整，请重新选择原文件');
    const full = bytes.length - (bytes.length % 64);
    sha256Blocks(bytes.subarray(0, full), digest, words);
    if (end === length) tail.set(bytes.subarray(full));
    onProgress(end);
  }
  tail[length % 64] = 0x80;
  new DataView(tail.buffer).setBigUint64(tail.length - 8, BigInt(length) * 8n);
  sha256Blocks(tail, digest, words);
  return Array.from(digest, (word) => word.toString(16).padStart(8, '0')).join('');
}

const pendingKey = 'fileHub.pending.v1.';
const validUploadId = /^[a-f0-9]{32}$/;
const retryableStatus = new Set([0, 408, 409, 429, 500, 502, 503, 504]);
busyStates.add('checking');
busyStates.add('offline');

function uploadRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('');
}

// Use one key per upload so different tabs do not overwrite each other's queue.
function rememberUpload({ uploadId, name, size, lastModified, offset }) {
  try {
    localStorage.setItem(
      pendingKey + uploadId,
      JSON.stringify({ name, size, lastModified, offset, time: Date.now() })
    );
  } catch {
    /* Uploads also work when this browser blocks local storage. */
  }
}

function forgetUpload(item) {
  if (!item.uploadId) return;
  try {
    localStorage.removeItem(pendingKey + item.uploadId);
  } catch {
    /* Storage unavailable. */
  }
}

function pendingUploadKeys() {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(pendingKey));
  } catch {
    return [];
  }
}

function restoreUploads() {
  if (!state.authenticated) return;
  const now = Date.now();
  const ttl = (state.config.upload_ttl || 7200) * 1000;
  const known = new Set(state.queue.map((item) => item.uploadId));
  const completed = new Set(state.files.map((file) => file.id));
  let restored = 0;
  for (const key of pendingUploadKeys()) {
    const uploadId = key.slice(pendingKey.length);
    if (known.has(uploadId)) continue;
    let record;
    try {
      const raw = localStorage.getItem(key);
      if (raw && raw.length <= 16384) record = JSON.parse(raw);
    } catch {
      /* Invalid records are removed below. */
    }
    if (
      !validUploadId.test(uploadId) ||
      completed.has(uploadId) ||
      !record ||
      typeof record.name !== 'string' ||
      !record.name ||
      record.name.length > 2048 ||
      !Number.isSafeInteger(record.size) ||
      record.size < 0 ||
      !Number.isSafeInteger(record.offset) ||
      record.offset < 0 ||
      record.offset > record.size ||
      !Number.isSafeInteger(record.lastModified) ||
      !Number.isSafeInteger(record.time) ||
      record.time > now ||
      now - record.time > ttl
    ) {
      forgetUpload({ uploadId });
      continue;
    }
    const { name, size, lastModified, offset } = record;
    addQueueItem({ uploadId, name, size, lastModified, offset, status: 'reselect', verify: true });
    if (++restored >= 128) break;
  }
  updateQueueSummary();
}

function resetTransfers() {
  for (const item of state.queue) {
    item.disposed = true;
    item.controller?.abort();
    item.file = null;
  }
  for (const key of pendingUploadKeys()) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* Storage unavailable. */
    }
  }
  state.queue = [];
  state.dragDepth = 0;
  $('dropZone').classList.remove('dragging');
  $('fileInput').value = '';
  $('uploadQueue').replaceChildren();
  updateQueueSummary();
}

function pauseAllTransfers() {
  for (const item of state.queue) {
    if (busyStates.has(item.status)) pauseUpload(item);
  }
}

function resumeOnline() {
  if (!state.authenticated) return;
  for (const item of state.queue) {
    if (item.status === 'offline') setUploadState(item, 'queued');
  }
  processQueue();
}

function queueFiles(files) {
  if (!state.authenticated || state.loggingOut) return;
  for (const file of Array.from(files)) {
    if (file.size > state.config.max_file_size) {
      toast(`${file.name} 超过单个文件大小上限`);
      continue;
    }
    const match = state.queue.find(
      (item) =>
        !['done', 'cancelled'].includes(item.status) &&
        item.name === file.name &&
        item.size === file.size &&
        item.lastModified === file.lastModified
    );
    if (match) {
      if (match.status === 'reselect') attachOriginal(match, file);
      else toast(`${file.name} 已在传输队列中`);
      continue;
    }
    addQueueItem({
      file,
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      status: 'queued',
    });
  }
  $('fileInput').value = '';
  updateQueueSummary();
  processQueue();
}

function attachOriginal(item, file) {
  if (!state.authenticated || state.loggingOut || item.disposed || item.status !== 'reselect') return;
  if (file.name !== item.name || file.size !== item.size || file.lastModified !== item.lastModified) {
    setUploadState(item, 'reselect', '文件名、大小或修改时间不同，请重选原文件');
    return;
  }
  item.file = file;
  item.verify = true;
  setUploadState(item, 'queued');
  processQueue();
}

function addQueueItem(fields) {
  const item = {
    file: null,
    owner: $('deviceName').value.trim() || '未命名设备',
    requestId: uploadRequestId(),
    uploadId: null,
    controller: null,
    offset: 0,
    speed: 0,
    error: '',
    ...fields,
  };
  item.displayed = item.offset;
  state.queue.push(item);
  const li = node('li', 'queue-item');
  const row = node('div', 'queue-row');
  const name = node('span', 'queue-name', item.name);
  const action = node('button', 'queue-action'),
    cancelAction = node('button', 'queue-action');
  action.type = cancelAction.type = 'button';
  cancelAction.append(icon('close'));
  cancelAction.setAttribute('aria-label', `取消上传 ${item.name}`);
  cancelAction.title = '取消上传并释放空间';
  cancelAction.addEventListener('click', () => cancelUpload(item));
  action.addEventListener('click', () => {
    if (item.status === 'reselect') {
      const input = document.createElement('input');
      input.type = 'file';
      input.addEventListener(
        'change',
        () => {
          if (input.files[0]) attachOriginal(item, input.files[0]);
        },
        { once: true }
      );
      input.click();
    } else if (['paused', 'offline', 'error'].includes(item.status)) {
      setUploadState(item, 'queued');
      processQueue();
    } else if (busyStates.has(item.status)) pauseUpload(item);
  });
  name.title = item.name;
  row.append(icon('file'), name, action, cancelAction);
  const progress = node('div', 'queue-progress'),
    bar = node('span');
  progress.append(bar);
  progress.setAttribute('role', 'progressbar');
  progress.setAttribute('aria-label', `${item.name} 上传进度`);
  progress.setAttribute('aria-valuemin', '0');
  progress.setAttribute('aria-valuemax', '100');
  const detail = node('p', 'queue-detail');
  li.append(row, progress, detail);
  item.row = { li, action, cancelAction, progress, bar, detail };
  $('uploadQueue').append(li);
  renderQueueItem(item);
}

function setUploadState(item, status, error = '') {
  item.status = status;
  item.error = error;
  item.displayed = item.offset;
  item.speed = 0;
  if (status === 'done' || status === 'cancelled') {
    forgetUpload(item);
    item.file = null;
  }
  renderQueueItem(item);
  updateQueueSummary();
}

function renderQueueItem(item) {
  const { li, action, cancelAction, progress, bar, detail } = item.row;
  const percent =
    item.status === 'done' ? 100 : item.size ? Math.min(100, (item.displayed / item.size) * 100) : 0;
  bar.style.width = `${percent}%`;
  progress.setAttribute('aria-valuenow', String(Math.round(percent)));
  if (li.dataset.status !== item.status) {
    li.dataset.status = item.status;
    li.className = `queue-item ${item.status}`;
    action.hidden = cancelAction.hidden = ['done', 'cancelled', 'finishing'].includes(item.status);
    const [glyph, label] = {
      reselect: ['refresh', '重选'],
      error: ['refresh', '重试'],
      paused: ['play', '继续'],
      offline: ['play', '重试'],
    }[item.status] || ['pause', '暂停'];
    action.title = `${label}上传`;
    action.setAttribute('aria-label', `${label}上传 ${item.name}`);
    action.replaceChildren(icon(glyph));
    if (label !== '暂停') action.append(document.createTextNode(label));
  }
  const progressText = `${formatBytes(item.displayed)} / ${formatBytes(item.size)}`;
  const messages = {
    queued: `${formatBytes(item.size)} · 等待上传`,
    uploading: `${Math.floor(percent)}% · ${progressText}${item.speed > 0 ? ` · ${formatBytes(item.speed)}/s` : ''}`,
    retrying: '连接中断，正在重试…',
    offline: `${progressText} · 网络恢复后自动继续`,
    checking: `正在校验已传内容 · ${item.checkedPercent || 0}%`,
    finishing: '正在确认上传结果…',
    paused: `已暂停 · ${progressText}`,
    reselect: `${progressText} · 重选原文件继续上传`,
    done: `${formatBytes(item.size)} · 上传完成`,
    cancelled: '已取消上传',
    error: '上传失败，请重试',
  };
  detail.textContent = item.error || messages[item.status];
}

function updateQueueSummary() {
  $('queueSection').hidden = !state.queue.length;
  const pending = state.queue.filter((item) => !['done', 'cancelled'].includes(item.status)).length;
  $('queueCount').textContent = pending ? `${pending} 个待完成` : `${state.queue.length} 个`;
  $('clearQueueButton').hidden = pending === state.queue.length;
}

function waitForRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('已中止', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function uploadChunk(item, chunk, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/uploads/${item.uploadId}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('Upload-Offset', String(item.offset));
    // A slow connection can take more than two minutes to send 8 MiB. Limit
    // idle time instead of imposing a maximum duration on a moving transfer.
    let idleTimer;
    let timedOut = false;
    const watchProgress = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        xhr.abort();
      }, 120000);
    };
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    xhr.onloadend = () => {
      clearTimeout(idleTimer);
      signal.removeEventListener('abort', abort);
    };
    let lastTime = performance.now(),
      lastBytes = 0;
    xhr.upload.onprogress = (event) => {
      if (signal.aborted) return;
      watchProgress();
      const now = performance.now(),
        elapsed = (now - lastTime) / 1000;
      if (elapsed >= 0.25) {
        item.speed = (event.loaded - lastBytes) / elapsed;
        lastTime = now;
        lastBytes = event.loaded;
      }
      item.displayed = item.offset + event.loaded;
      renderQueueItem(item);
    };
    xhr.onload = () => {
      let data;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else {
        if (xhr.status === 401 && !signal.aborted) loseSession();
        reject(new ApiError(data.error || `上传失败（${xhr.status}）`, xhr.status));
      }
    };
    xhr.onerror = () => reject(new ApiError('网络连接中断，请重试'));
    xhr.onabort = () =>
      reject(timedOut ? new ApiError('上传超时，请重试') : new DOMException('已中止', 'AbortError'));
    xhr.send(chunk);
    watchProgress();
  });
}

async function releaseReservation(uploadId) {
  try {
    await api(`/api/uploads/${uploadId}`, { method: 'DELETE' });
  } catch (error) {
    if (![404, 410].includes(error.status)) {
      if (!state.loggingOut && error.status !== 401) toast('上传已停止，未完成的分块将在超时后自动清理');
      return false;
    }
  }
  if (state.authenticated && !state.loggingOut) loadFiles({ quiet: true });
  return true;
}

function pauseUpload(item) {
  item.controller?.abort();
  setUploadState(item, 'paused');
}

function cancelUpload(item) {
  if (['done', 'cancelled', 'finishing'].includes(item.status)) return;
  item.controller?.abort();
  setUploadState(item, 'cancelled');
  if (item.uploadId) return releaseReservation(item.uploadId);
  return item.creating;
}

async function cancelBeforeLogout() {
  const pending = state.queue.filter((item) => !['cancelled', 'done', 'finishing'].includes(item.status));
  const results = await Promise.allSettled(pending.map(cancelUpload));
  return results.every((result) => result.status === 'fulfilled' && result.value !== false);
}

async function createUpload(item) {
  // Let an in-flight creation finish even after a pause or cancel. Otherwise
  // the server may reserve space without the client ever learning its ID.
  const upload = await api(
    '/api/uploads',
    jsonRequest('POST', {
      name: item.name,
      size: item.size,
      owner: item.owner,
      request_id: item.requestId,
    })
  );
  if (item.disposed) return;
  if (!validUploadId.test(upload.id) || upload.size !== item.size)
    throw new ApiError('无法确认上传任务，请重试');
  item.uploadId = upload.id;
  if (item.status === 'cancelled') {
    return releaseReservation(item.uploadId);
  }
  rememberUpload(item);
  if (state.authenticated && !state.loggingOut) loadFiles({ quiet: true });
  if (upload.offset > 0) item.verify = true;
}

function serverFileName(name) {
  // Mirror clean_name() on the server, including code-point based truncation.
  const clean = name.replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_').replace(/^[ .]+|[ .]+$/g, '');
  return [...clean].slice(0, 180).join('') || 'file';
}

async function synchronizeOffset(item, signal) {
  const info = await api(`/api/uploads/${item.uploadId}`, { signal });
  if (signal.aborted) return;
  const { offset, size, prefix_sha256: digest } = info;
  if (
    info.id !== item.uploadId ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > item.size ||
    size !== item.size ||
    info.original_name !== serverFileName(item.name)
  ) {
    throw new Error('文件信息不匹配，请取消任务并重新上传');
  }
  // A fresh File object or progress committed by another tab must be checked
  // before appending. Neither a filename nor a cached offset proves identity.
  if (offset > 0 && (item.verify || offset !== item.offset)) {
    item.checkedPercent = 0;
    setUploadState(item, 'checking');
    const actual = await sha256Prefix(item.file, offset, signal, (bytes) => {
      const percent = Math.floor((bytes / offset) * 100);
      if (percent !== item.checkedPercent) {
        item.checkedPercent = percent;
        renderQueueItem(item);
      }
    });
    if (signal.aborted) return;
    if (actual !== digest) {
      item.file = null;
      setUploadState(item, 'reselect', '文件内容与已传部分不一致，请重选原文件');
      return;
    }
  }
  item.verify = false;
  item.offset = offset;
  if (info.completed) setUploadState(item, 'done');
  else rememberUpload(item);
}

async function runUpload(item) {
  const controller = new AbortController();
  const signal = controller.signal;
  item.controller = controller;
  let failures = 0;
  let synchronize = Boolean(item.uploadId);
  try {
    while (!signal.aborted && state.authenticated) {
      try {
        if (item.status !== 'uploading') setUploadState(item, 'uploading');
        if (!item.uploadId) {
          item.creating = createUpload(item);
          try {
            await item.creating;
          } finally {
            item.creating = null;
          }
          if (signal.aborted) return;
          synchronize = item.verify;
        }
        if (synchronize) {
          const before = item.offset;
          await synchronizeOffset(item, signal);
          if (signal.aborted || item.status === 'reselect') return;
          if (item.status === 'done') break;
          if (item.offset > before) failures = 0;
          synchronize = false;
          setUploadState(item, 'uploading');
        }
        if (item.offset === item.size) {
          setUploadState(item, 'finishing');
          const result = await api(`/api/uploads/${item.uploadId}/complete`, {
            method: 'POST',
            signal,
            timeoutMs: 120000,
          });
          if (signal.aborted) return;
          if (result.file?.id !== item.uploadId) throw new ApiError('未收到上传确认，请重试');
          setUploadState(item, 'done');
          break;
        }
        const end = Math.min(item.offset + state.config.chunk_size, item.size);
        const result = await uploadChunk(item, item.file.slice(item.offset, end), signal);
        if (signal.aborted) return;
        if (result.offset !== end) throw new ApiError('上传进度需要重新同步', 409);
        item.offset = item.displayed = end;
        failures = 0;
        rememberUpload(item);
        renderQueueItem(item);
      } catch (error) {
        if (signal.aborted) return;
        // An offline browser hint alone doesn't rule out LAN connectivity.
        if (error.status === 0 && !navigator.onLine) {
          setUploadState(item, 'offline');
          return;
        }
        if (item.uploadId && [404, 410].includes(error.status)) {
          forgetUpload(item);
          item.uploadId = null;
          item.offset = 0;
          item.requestId = uploadRequestId();
          setUploadState(item, 'error', '上传任务已过期，点击重试从头上传');
          return;
        }
        if (!retryableStatus.has(error.status) || failures >= 3) {
          setUploadState(item, 'error', error.message || '上传失败，请重试');
          return;
        }
        // Retry the whole sync+write cycle, including a failed GET. If the
        // last reply was lost, use the server offset before sending more data.
        synchronize = Boolean(item.uploadId);
        setUploadState(item, 'retrying');
        await waitForRetry(1000 * 2 ** failures++, signal);
      }
    }
    if (item.status === 'done') loadFiles({ quiet: true });
  } catch (error) {
    if (!signal.aborted) setUploadState(item, 'error', error.message);
  } finally {
    item.controller = null;
  }
}

async function processQueue() {
  if (state.processing || !state.authenticated) return;
  state.processing = true;
  try {
    let next;
    while (state.authenticated && (next = state.queue.find((item) => item.status === 'queued'))) {
      await runUpload(next);
    }
  } finally {
    state.processing = false;
    updateQueueSummary();
  }
}

$('clearQueueButton').addEventListener('click', () => {
  state.queue = state.queue.filter((item) => {
    if (!['done', 'cancelled'].includes(item.status)) return true;
    item.row.li.remove();
    return false;
  });
  updateQueueSummary();
});

const uploadDropZone = $('dropZone');
uploadDropZone.addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (event) => queueFiles(event.target.files));
uploadDropZone.addEventListener('dragenter', (event) => {
  event.preventDefault();
  state.dragDepth++;
  uploadDropZone.classList.add('dragging');
});
uploadDropZone.addEventListener('dragover', (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
uploadDropZone.addEventListener('dragleave', (event) => {
  event.preventDefault();
  if (--state.dragDepth <= 0) {
    state.dragDepth = 0;
    uploadDropZone.classList.remove('dragging');
  }
});
uploadDropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  state.dragDepth = 0;
  uploadDropZone.classList.remove('dragging');
  queueFiles(event.dataTransfer.files);
});
for (const name of ['dragover', 'drop']) {
  window.addEventListener(name, (event) => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  });
}
document.addEventListener('paste', (event) => {
  if (
    !state.authenticated ||
    event.defaultPrevented ||
    event.target.closest?.('input, textarea, [contenteditable], dialog') ||
    document.querySelector('dialog[open]') ||
    !event.clipboardData?.files.length
  )
    return;
  event.preventDefault();
  queueFiles(event.clipboardData.files);
});
