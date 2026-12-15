/* Lucian UX/UI Prompt #403 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#403 */
/* Lucian UX/UI Prompt #032 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#032 */
/* Lucian UX/UI Prompt #478 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#478 */
/* Lucian UX/UI Prompt #219 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#219 */
'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  config: null,
  files: [],
  queue: [],
  authenticated: false,
  loggingOut: false,
  processing: false,
  filesLoading: false,
  refreshSequence: 0,
  dragDepth: 0,
  deleteTarget: null,
  toastTimer: null,
  authGeneration: 0,
  renderedSignature: null,
  etag: null,
  page: 0,
  selected: new Set(),
  shareUrl: null,
  configTime: 0,
};
const busyStates = new Set(['queued', 'uploading', 'retrying', 'finishing']);
const byteFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function formatBytes(value) {
  let number = Math.max(0, Number(value) || 0),
    unit = 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  while (number >= 1024 && unit < units.length - 1) {
    number /= 1024;
    unit++;
  }
  return `${byteFormat.format(number)} ${units[unit]}`;
}

function icon(name) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  element.classList.add('icon');
  element.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  element.append(use);
  return element;
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function toast(message) {
  clearTimeout(state.toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  state.toastTimer = setTimeout(() => {
    $('toast').hidden = true;
  }, 4500);
}

function connection(mode, message) {
  $('connection').className = `connection ${mode}`;
  $('connectionText').textContent = message;
}

function showView(view) {
  for (const name of ['loadingView', 'loginView', 'appView']) $(name).hidden = name !== view;
  $('logoutButton').hidden = view !== 'appView' || !state.config?.auth_required;
}

const pageSize = 50;
const bundleLimit = 50;

async function api(path, options = {}) {
  const { timeoutMs = 30000, withETag = false, ...requestOptions } = options;
  const controller = new AbortController(),
    externalSignal = requestOptions.signal;
  const generation = state.authGeneration;
  let timedOut = false;
  const abort = () => controller.abort();
  if (externalSignal?.aborted) controller.abort();
  else externalSignal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...requestOptions,
      signal: controller.signal,
    });
    if (withETag && response.status === 304) return null;
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw error;
      if (response.ok) throw new ApiError('服务器返回了无法识别的数据');
      data = {};
    }
    if (!response.ok) {
      if (
        state.authenticated &&
        generation === state.authGeneration &&
        response.status === 401 &&
        path !== '/api/login'
      )
        loseSession();
      throw new ApiError(data.error || `请求失败（${response.status}）`, response.status);
    }
    if (withETag) data.etag = response.headers.get('ETag');
    return data;
  } catch (error) {
    if (timedOut) throw new ApiError('请求超时，请稍后重试');
    if (error instanceof ApiError || error.name === 'AbortError') throw error;
    throw new ApiError('网络连接失败，请检查网络后重试');
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abort);
  }
}

function jsonRequest(method, value, signal) {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value), signal };
}

const codeInput = $('accessCode');
const codeField = codeInput.parentElement;
function syncField() {
  const focused = document.activeElement === codeInput;
  codeField.classList.toggle('is-f', focused);
  codeField.classList.toggle('is-up', focused || !!codeInput.value);
}
function setCodeVisible(visible) {
  codeInput.type = visible ? 'text' : 'password';
  $('revealCode').setAttribute('aria-pressed', String(visible));
  $('revealCode').setAttribute('aria-label', visible ? '隐藏访问码' : '显示访问码');
}
function loginError(message = '') {
  $('loginError').textContent = message;
  $('loginError').classList.toggle('is-on', !!message);
  codeInput.setAttribute('aria-invalid', String(!!message));
  codeField.classList.toggle('is-err', !!message);
  codeField.classList.toggle('is-shake', !!message);
}
codeField.addEventListener('animationend', () => codeField.classList.remove('is-shake'));
for (const event of ['focus', 'blur', 'input', 'change']) codeInput.addEventListener(event, syncField);
codeInput.addEventListener('input', () => loginError());
$('revealCode').addEventListener('click', () => setCodeVisible(codeInput.type === 'password'));

function loseSession(explicit = false) {
  state.authenticated = false;
  state.authGeneration++;
  state.refreshSequence++;
  state.filesLoading = false;
  state.config = state.shareUrl = state.etag = state.renderedSignature = state.deleteTarget = null;
  state.files = [];
  state.page = 0;
  state.selected.clear();
  if (explicit) resetTransfers();
  else pauseAllTransfers();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close('cancel');
  for (const id of ['searchInput', 'detailsChecksum', 'shareAddress', 'accessCode']) $(id).value = '';
  for (const id of [
    'fileList',
    'detailsName',
    'detailsMeta',
    'deleteFileName',
    'storageText',
    'endpointInfo',
    'toast',
    'lastUpdated',
    'loginStatus',
  ])
    $(id).replaceChildren();
  document.querySelector('.u478-q svg')?.remove();
  document.querySelector('.u478-u').textContent = '';
  $('bundle').removeAttribute('href');
  for (const id of ['batch', 'fileTable', 'pagination', 'toast', 'filesError', 'filesEmpty'])
    $(id).hidden = true;
  $('fileCount').textContent = '0';
  $('storageMeter').hidden = true;
  setCodeVisible(false);
  loginError(explicit ? '' : '访问已过期，请重新输入访问码');
  syncField();
  showView('loginView');
  connection('online', '等待验证');
}

async function enter(config, fromLogin = false) {
  state.authenticated = true;
  const generation = ++state.authGeneration;
  applyConfig(config);
  showView('appView');
  connection('online', '已连接');
  if (fromLogin) $('workspaceTitle').focus({ preventScroll: true });
  await loadFiles();
  if (generation === state.authGeneration && state.authenticated) restoreUploads();
}
async function initialize() {
  $('globalError').hidden = $('reconnectButton').hidden = true;
  showView('loadingView');
  $('loadingView').querySelector('.spinner').hidden = false;
  $('loadingView').querySelector('h1').textContent = '正在连接文件中转站';
  connection('', '正在连接');
  try {
    const config = await api('/api/status');
    if (config.authenticated) await enter(config);
    else {
      showView('loginView');
      connection('online', '等待验证');
      syncField();
    }
  } catch (error) {
    connection('offline', '连接失败');
    $('globalError').textContent = error.message;
    $('globalError').hidden = $('reconnectButton').hidden = false;
    $('loadingView').querySelector('.spinner').hidden = true;
    $('loadingView').querySelector('h1').textContent = '暂时无法连接，请确认中转站已启动';
  }
}

async function login(event) {
  event.preventDefault();
  const button = $('loginButton');
  if (button.disabled) return;
  button.disabled = codeInput.readOnly = true;
  button.classList.add('is-busy');
  loginError();
  $('loginStatus').textContent = '正在验证访问码';
  try {
    await api('/api/login', jsonRequest('POST', { code: codeInput.value }));
    const config = await api('/api/status');
    if (!config.authenticated) throw new ApiError('无法保存登录状态，请允许此网站使用 Cookie');
    button.classList.replace('is-busy', 'is-ok');
    $('loginStatus').textContent = '验证成功';
    codeInput.value = '';
    setCodeVisible(false);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
      await new Promise((resolve) => setTimeout(resolve, 300));
    await enter(config, true);
  } catch (error) {
    $('loginStatus').textContent = '';
    loginError(error.message);
    codeInput.focus();
    codeInput.select();
  } finally {
    button.classList.remove('is-busy', 'is-ok');
    button.disabled = codeInput.readOnly = false;
  }
}
$('logoutDialog').addEventListener('close', () => {
  if (state.authenticated && $('logoutDialog').returnValue === 'logout') logout();
});
function requestLogout() {
  if (state.queue.some((item) => !['cancelled', 'done'].includes(item.status))) {
    $('logoutDialog').returnValue = 'cancel';
    $('logoutDialog').showModal();
  } else logout();
}
async function logout() {
  const generation = state.authGeneration;
  state.loggingOut = true;
  $('appView').inert = true;
  $('logoutButton').disabled = true;
  try {
    const released = await cancelBeforeLogout();
    if (state.authGeneration !== generation) return;
    await api('/api/logout', { method: 'POST' });
    loseSession(true);
    toast(released ? '已退出文件中转站' : '已退出，未能释放的上传空间将在超时后自动清理');
  } catch (error) {
    toast(error.message);
  } finally {
    state.loggingOut = false;
    $('appView').inert = false;
    $('logoutButton').disabled = false;
  }
}

function duration(seconds) {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const hours = Math.floor(minutes / 60);
  return [hours && hours + ' 小时', minutes % 60 && (minutes % 60) + ' 分钟'].filter(Boolean).join(' ');
}
function updateRetention() {
  const config = state.config;
  if (!config) return;
  const remaining = config.next_cleanup
    ? config.next_cleanup - config.server_time - (Date.now() - state.configTime) / 1000
    : null;
  $('cleanupInfo').textContent =
    remaining === null
      ? '未启用定时清理'
      : remaining <= 0
        ? '正在等待清理结果'
        : duration(remaining) + '后清理共享文件';
  $('cleanupDetail').textContent =
    remaining === null
      ? '有访问权限的人可以删除文件，请及时保存。'
      : '每天 ' + config.cleanup_time + '（服务器时间）清理已上传的文件，请及时下载。';
  $('cleanupInfo')
    .closest('.retention')
    .classList.toggle('soon', remaining !== null && remaining < 3600);
}
function localOnly(host) {
  return /^(localhost\.?|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])$/i.test(host);
}
function getShareUrl(config) {
  try {
    const url = new URL(config.public_url || config.share_url || location.origin);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      localOnly(url.hostname) ||
      url.username ||
      url.password
    )
      return null;
    return url.origin;
  } catch {
    return null;
  }
}
function isLan(url) {
  const host = new URL(url).hostname;
  return (
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[(?:fe80|fd|fc))/.test(host) ||
    /\.local$/i.test(host)
  );
}
function applyConfig(config) {
  state.config = config;
  state.configTime = Date.now();
  $('uploadHint').textContent = '单个文件最大 ' + formatBytes(config.max_file_size) + ' · 支持粘贴';
  $('resumeHint').textContent =
    '上传可暂停。刷新后请重选原文件续传，未完成的上传闲置 ' + duration(config.upload_ttl) + '后清理。';
  updateRetention();
  const url = getShareUrl(config);
  if (url !== state.shareUrl && $('shareDialog').open) $('shareDialog').close();
  state.shareUrl = url;
  $('shareActions').hidden = !url;
  const scope = config.public_url ? '公网分享' : url && isLan(url) ? '局域网分享' : '当前入口';
  $('endpointInfo').textContent = url ? scope + ' · ' + url : '仅本机可用，公网启动后会自动显示分享链接';
  $('endpointInfo').title = url || '';
  $('shareScope').textContent =
    scope === '局域网分享'
      ? '请使用同一局域网内的设备扫码。'
      : scope === '公网分享'
        ? '其他设备可使用移动网络或 Wi-Fi 扫码。'
        : '请使用可访问当前地址的设备扫码。';
}
let checkingStatus = false;
async function refreshStatus() {
  if (!state.authenticated || checkingStatus) return;
  checkingStatus = true;
  const generation = state.authGeneration;
  try {
    const config = await api('/api/status');
    if (generation !== state.authGeneration) return;
    if (config.authenticated) applyConfig(config);
    else loseSession();
  } catch (error) {
    if (generation === state.authGeneration) connection('offline', '连接异常');
  } finally {
    checkingStatus = false;
  }
}
async function copyText(value) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      /* Try browser selection below. */
    }
  }
  const input = node('textarea', 'sr-only', value);
  input.readOnly = true;
  const parent = document.querySelector('dialog[open]') || document.body;
  const focus = document.activeElement;
  parent.append(input);
  try {
    input.select();
    if (!document.execCommand('copy')) throw new Error('复制失败');
  } finally {
    input.remove();
    focus?.focus({ preventScroll: true });
  }
}

const shareCard = document.querySelector('.u478');
const copyButton = shareCard.querySelector('.u478-cp');
let copiedTimer;
function openShare() {
  const url = state.shareUrl;
  if (!url) return;
  $('shareAddress').value = url;
  const box = shareCard.querySelector('.u478-q');
  box.hidden = !drawShareCode(box, url);
  $('shareTitle').textContent = box.hidden ? '分享链接' : '扫码分享';
  shareCard.querySelector('.u478-u').textContent = box.hidden ? '地址较长，请复制链接' : new URL(url).host;
  shareCard.querySelector('.u478-live').textContent = '';
  $('shareDialog').showModal();
  requestAnimationFrame(() => shareCard.classList.add('is-in'));
}
$('shareDialog').addEventListener('close', () => {
  shareCard.classList.remove('is-in');
  copyButton.classList.remove('is-ok');
});
async function copyShareLink() {
  const url = state.shareUrl;
  if (!url) return;
  try {
    await copyText(url);
    if (url !== state.shareUrl) return;
    if (!$('shareDialog').open) return toast('链接已复制，请单独告诉对方访问码');
    clearTimeout(copiedTimer);
    copyButton.classList.add('is-ok');
    shareCard.querySelector('.u478-live').textContent = '分享链接已复制';
    copiedTimer = setTimeout(() => copyButton.classList.remove('is-ok'), 2200);
  } catch {
    if (url !== state.shareUrl) return;
    if (!$('shareDialog').open) openShare();
    $('shareAddress').focus();
    $('shareAddress').select();
    $('shareScope').textContent = '无法自动复制，请手动复制已选中的分享地址。';
  }
}

function updateStorage(data) {
  const used = data.used_bytes || 0,
    reserved = data.reserved_bytes || 0,
    total = data.storage_limit || 0;
  const parts = ['已用 ' + formatBytes(used)];
  if (reserved) parts.push('上传预留 ' + formatBytes(reserved));
  if (total) parts.push('可用 ' + formatBytes(total - used - reserved) + ' / ' + formatBytes(total));
  $('storageText').textContent = parts.join(' · ');
  const percent = total ? Math.min(100, ((used + reserved) / total) * 100) : 0;
  $('storageMeter').hidden = !total;
  $('storageMeter').setAttribute('aria-valuenow', String(Math.round(percent)));
  $('storageMeter').setAttribute('aria-valuetext', $('storageText').textContent);
  $('storageMeter').classList.toggle('full', percent >= 90);
  $('storageBar').style.width = percent + '%';
}
async function loadFiles({ quiet = false } = {}) {
  if (!state.authenticated) return;
  const sequence = ++state.refreshSequence,
    generation = state.authGeneration;
  const current = () =>
    sequence === state.refreshSequence && generation === state.authGeneration && state.authenticated;
  state.filesLoading = true;
  if (!quiet) {
    $('refreshButton').disabled = true;
    $('filesError').hidden = true;
    if (!state.files.length) {
      $('filesLoading').hidden = false;
      $('filesEmpty').hidden = true;
    }
  }
  const headers = quiet && state.etag ? { 'If-None-Match': state.etag } : {};
  let redraw = !quiet || !$('filesError').hidden || !$('filesLoading').hidden;
  try {
    const data = await api('/api/files', { headers, withETag: true });
    if (!current()) return;
    if (data) {
      redraw = true;
      state.files = data.files;
      state.etag = data.etag;
      updateStorage(data);
      if (state.selected.size) {
        const present = new Set(state.files.map((file) => file.id));
        for (const id of state.selected) if (!present.has(id)) state.selected.delete(id);
      }
    }
    $('filesError').hidden = true;
    $('lastUpdated').textContent =
      new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + ' 已同步';
    connection('online', '已连接');
  } catch (error) {
    if (!current()) return;
    $('filesError').textContent = error.message + '。请刷新列表重试。';
    $('filesError').hidden = false;
    $('filesEmpty').hidden = true;
    connection('offline', '连接异常');
  } finally {
    if (current()) {
      state.filesLoading = false;
      $('refreshButton').disabled = false;
      $('filesLoading').hidden = true;
      if (redraw) renderFiles();
    }
  }
}

function updateSelection() {
  let checked = 0;
  const rows = $('fileList').children;
  for (const row of rows) {
    const selected = state.selected.has(row.dataset.fileId);
    if (selected) checked++;
    row.classList.toggle('selected', selected);
    row.querySelector('input').checked = selected;
  }
  $('selectPage').checked = checked > 0 && checked === rows.length;
  $('selectPage').indeterminate = checked > 0 && checked < rows.length;
  const count = state.selected.size;
  $('batch').hidden = !count;
  $('selectedCount').textContent = '已选 ' + count + ' 项' + (checked < count ? '（含其他页）' : '');
  if (count) $('bundle').href = '/api/bundle?ids=' + [...state.selected].map(encodeURIComponent).join(',');
  else $('bundle').removeAttribute('href');
}
function selectFiles(ids, checked) {
  for (const id of ids) {
    if (!checked) state.selected.delete(id);
    else if (!state.selected.has(id)) {
      if (state.selected.size >= bundleLimit) {
        toast('一次最多打包 ' + bundleLimit + ' 个文件');
        break;
      }
      state.selected.add(id);
    }
  }
  updateSelection();
}
$('selectPage').addEventListener('change', (event) =>
  selectFiles(
    [...$('fileList').children].map((row) => row.dataset.fileId),
    event.target.checked
  )
);
$('deselect').addEventListener('click', () => {
  state.selected.clear();
  updateSelection();
  $('selectPage').focus();
});
function fileType(name) {
  const ext = name.match(/\.([a-z0-9]{1,4})$/i)?.[1].toUpperCase();
  const type = node('span', 'file-type', ext);
  type.setAttribute('aria-hidden', 'true');
  if (!ext) type.append(icon('file'));
  else if (/^(PNG|JPG|JPEG|HEIC|GIF|BMP|WEBP|SVG)$/.test(ext)) type.classList.add('photo-type');
  else if (/^(MOV|MP4|MP3|WAV|FLAC|M4A|MKV|AVI)$/.test(ext)) type.classList.add('media');
  else if (/^(XLSX?|CSV|ODS)$/.test(ext)) type.classList.add('sheet');
  else if (/^(DOCX?|TXT|MD|ODT)$/.test(ext)) type.classList.add('document');
  else if (ext === 'PDF') type.classList.add('pdf');
  return type;
}

function fileDate(value) {
  const date = new Date(typeof value === 'number' ? value * (value < 1e12 ? 1000 : 1) : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function renderFiles() {
  const query = $('searchInput').value.trim().toLocaleLowerCase();
  const files = state.files.filter((file) =>
    `${file.original_name} ${file.owner || ''}`.toLocaleLowerCase().includes(query)
  );
  const sort = $('sortSelect').value;
  files.sort((a, b) =>
    sort === 'name'
      ? collator.compare(a.original_name, b.original_name)
      : sort === 'size'
        ? b.size - a.size
        : ((fileDate(a.created_at)?.getTime() || 0) - (fileDate(b.created_at)?.getTime() || 0)) *
          (sort === 'oldest' ? 1 : -1)
  );
  $('fileCount').textContent = query ? `${files.length} / ${state.files.length}` : String(state.files.length);
  $('filesEmpty').hidden = Boolean(files.length) || state.filesLoading || !$('filesError').hidden;
  $('fileTable').hidden = !files.length;
  $('emptyTitle').textContent = query ? '没有找到相关文件' : '还没有共享文件';
  $('emptyDescription').textContent = query
    ? '换一个文件名或设备名称试试。'
    : '在任一设备上上传文件，这里会自动更新。';
  const pages = Math.max(1, Math.ceil(files.length / pageSize));
  state.page = Math.max(0, Math.min(pages - 1, state.page));
  $('pagination').hidden = pages < 2;
  $('pageInfo').textContent = state.page + 1 + ' / ' + pages;
  $('prevPage').disabled = !state.page;
  $('nextPage').disabled = state.page === pages - 1;
  const page = files.slice(state.page * pageSize, (state.page + 1) * pageSize);
  const signature = JSON.stringify(page);
  if (state.renderedSignature === signature) return updateSelection();
  state.renderedSignature = signature;
  const focusedRow = document.activeElement?.closest('.file-row');
  const focusedId = focusedRow?.dataset.fileId,
    focusedAction = document.activeElement?.dataset.action;
  $('fileList').replaceChildren();
  const fragment = document.createDocumentFragment();
  for (const file of page) {
    const row = node('div', 'file-row');
    row.setAttribute('role', 'row');
    row.dataset.fileId = file.id;
    const main = node('div', 'file-main');
    main.setAttribute('role', 'cell');
    const select = node('span');
    select.setAttribute('role', 'cell');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.action = 'select';
    checkbox.setAttribute('aria-label', '选择 ' + file.original_name);
    checkbox.addEventListener('change', () => selectFiles([file.id], checkbox.checked));
    select.append(checkbox);
    const type = fileType(file.original_name);
    const copy = node('div', 'file-copy'),
      name = node('button', 'file-name file-details-button', file.original_name);
    name.dataset.action = 'details';
    name.title = `${file.original_name} · 查看详情与校验码`;
    name.type = 'button';
    name.setAttribute('aria-label', `查看 ${file.original_name} 的详情与校验码`);
    name.addEventListener('click', () => showDetails(file));
    const owner = node('div', 'file-owner', '来自 ' + (file.owner || '未命名设备'));
    owner.prepend(node('span', 'mobile-size', formatBytes(file.size) + ' · '));
    copy.append(name, owner);
    main.append(type, copy);
    const size = node('div', 'file-size', formatBytes(file.size));
    size.setAttribute('role', 'cell');
    const date = fileDate(file.created_at),
      dateCell = node(
        'div',
        'file-date',
        date ? date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) : '—'
      );
    dateCell.setAttribute('role', 'cell');
    if (date) {
      dateCell.append(
        node('small', '', date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }))
      );
      dateCell.title = date.toLocaleString('zh-CN');
    }
    const actions = node('div', 'file-actions');
    actions.setAttribute('role', 'cell');
    const download = node('a', 'icon-button download-button');
    download.dataset.action = 'download';
    download.href = `/download/${encodeURIComponent(file.id)}`;
    download.setAttribute('download', file.original_name);
    download.setAttribute('aria-label', `下载 ${file.original_name}`);
    download.title = '下载文件';
    download.append(icon('download'));
    const remove = node('button', 'icon-button delete-button');
    remove.dataset.action = 'delete';
    remove.type = 'button';
    remove.setAttribute('aria-label', `删除 ${file.original_name}`);
    remove.title = '删除文件';
    remove.append(icon('trash'));
    remove.addEventListener('click', () => {
      state.deleteTarget = file;
      $('deleteFileName').textContent = file.original_name;
      $('deleteDialog').returnValue = 'cancel';
      $('deleteDialog').showModal();
    });
    actions.append(download, remove);
    row.append(select, main, size, dateCell, actions);
    fragment.append(row);
  }
  $('fileList').append(fragment);
  updateSelection();
  if (focusedId) {
    const replacement = [...$('fileList').children].find((row) => row.dataset.fileId === focusedId);
    const action =
      replacement &&
      [...replacement.querySelectorAll('[data-action]')].find(
        (element) => element.dataset.action === focusedAction
      );
    (action || $('refreshButton')).focus({ preventScroll: true });
  }
}

async function deleteFile(file) {
  if (!file) return;
  try {
    await api(`/api/files/${encodeURIComponent(file.id)}`, { method: 'DELETE' });
    toast(`已删除 ${file.original_name}`);
    await loadFiles();
  } catch (error) {
    toast(error.message);
  }
}

function showDetails(file) {
  $('detailsName').textContent = file.original_name;
  const date = fileDate(file.created_at);
  $('detailsMeta').textContent =
    `${formatBytes(file.size)} · 来自 ${file.owner || '未命名设备'}${date ? ` · ${date.toLocaleString('zh-CN')}` : ''}`;
  $('detailsChecksum').value = file.sha256 || '此文件暂无校验码';
  $('copyChecksumButton').disabled = !file.sha256;
  $('checksumStatus').textContent = '';
  $('detailsDialog').showModal();
}

function defaultDeviceName() {
  const ua = navigator.userAgent;
  return /iPhone|iPad/.test(ua)
    ? '我的 iPhone / iPad'
    : /Android/.test(ua)
      ? '我的 Android 手机'
      : /Macintosh/.test(ua)
        ? '我的 Mac'
        : /Windows/.test(ua)
          ? '我的 Windows 电脑'
          : '我的设备';
}

try {
  $('deviceName').value =
    localStorage.getItem('fileHubDeviceName') || localStorage.getItem('lanHubName') || defaultDeviceName();
} catch {
  $('deviceName').value = defaultDeviceName();
}
$('deviceName').addEventListener('input', () => {
  try {
    localStorage.setItem('fileHubDeviceName', $('deviceName').value);
  } catch {
    /* Device naming also works when storage is unavailable. */
  }
});
$('loginForm').addEventListener('submit', login);
$('logoutButton').addEventListener('click', requestLogout);
$('reconnectButton').addEventListener('click', initialize);
$('refreshButton').addEventListener('click', loadFiles);
$('copyLinkButton').addEventListener('click', copyShareLink);
$('deleteDialog').addEventListener('close', () => {
  const file = state.deleteTarget;
  state.deleteTarget = null;
  if ($('deleteDialog').returnValue === 'delete') deleteFile(file);
});

$('shareButton').addEventListener('click', openShare);
$('closeShare').addEventListener('click', () => $('shareDialog').close());
copyButton.addEventListener('click', copyShareLink);
$('copyChecksumButton').addEventListener('click', async () => {
  try {
    await copyText($('detailsChecksum').value);
    $('checksumStatus').textContent = '校验码已复制';
  } catch {
    $('detailsChecksum').focus();
    $('detailsChecksum').select();
    $('checksumStatus').textContent = '请手动复制已选中的校验码';
  }
});
$('searchInput').addEventListener('input', () => {
  state.page = 0;
  state.selected.clear();
  renderFiles();
});
$('sortSelect').addEventListener('change', () => {
  state.page = 0;
  renderFiles();
});
function changePage(step) {
  state.page += step;
  renderFiles();
  $('filesTitle').focus();
  $('filesTitle').scrollIntoView({ block: 'start' });
}
$('prevPage').addEventListener('click', () => changePage(-1));
$('nextPage').addEventListener('click', () => changePage(1));

const systemDark = matchMedia('(prefers-color-scheme: dark)');
function theme(value) {
  document.documentElement.dataset.theme = value;
  $('theme').setAttribute('aria-label', value === 'dark' ? '切换浅色模式' : '切换深色模式');
  document.querySelector('meta[name="theme-color"]').content = value === 'dark' ? '#0d1322' : '#f4f7fb';
}
function syncTheme() {
  let saved;
  try {
    saved = localStorage.getItem('fileHubTheme');
  } catch {}
  theme(['dark', 'light'].includes(saved) ? saved : systemDark.matches ? 'dark' : 'light');
}
syncTheme();
systemDark.addEventListener?.('change', syncTheme);
$('theme').addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  try {
    localStorage.setItem('fileHubTheme', next);
  } catch {}
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches)
    return theme(next);
  const rect = $('theme').getBoundingClientRect();
  root.style.setProperty('--cx', rect.left + rect.width / 2 + 'px');
  root.style.setProperty('--cy', rect.top + rect.height / 2 + 'px');
  const transition = document.startViewTransition(() => theme(next));
  transition.ready.catch(() => {
    /* Interrupted by a newer transition. */
  });
});

function syncWorkspace() {
  if (document.hidden || !state.authenticated) return;
  refreshStatus();
  if (!state.filesLoading) loadFiles({ quiet: true });
}
window.addEventListener('offline', () => {
  $('networkNotice').hidden = false;
  connection('offline', '网络已断开');
});
window.addEventListener('online', () => {
  $('networkNotice').hidden = true;
  if (state.authenticated) {
    resumeOnline();
    syncWorkspace();
  } else connection('', '网络已恢复');
});
window.addEventListener('beforeunload', (event) => {
  if (state.queue.some((item) => busyStates.has(item.status))) {
    event.preventDefault();
    event.returnValue = '';
  }
});
document.addEventListener('visibilitychange', syncWorkspace);
window.addEventListener('pageshow', (event) => {
  if (event.persisted) syncWorkspace();
});
setInterval(() => {
  if (!document.hidden && state.authenticated && !state.filesLoading) loadFiles({ quiet: true });
}, 10000);
setInterval(() => {
  if (document.hidden || !state.authenticated) return;
  updateRetention();
  const waiting = localOnly(location.hostname) && !state.shareUrl;
  if (Date.now() - state.configTime >= (waiting ? 3000 : 60000)) refreshStatus();
}, 3000);
document.addEventListener('DOMContentLoaded', initialize);
