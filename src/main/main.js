const { app, BrowserWindow, ipcMain, desktopCapturer, screen, systemPreferences, dialog, session, clipboard, safeStorage, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const dgram = require('dgram');
const net = require('net');
const WebSocket = require('ws');
const screenshot = require('screenshot-desktop');
const { mouse, keyboard, Button, Key, Point } = require('@nut-tree-fork/nut-js');

let mainWindow;
let controlOverlayWindow = null;
let hostServer = null;
let hostOptions = null;
let frameTimer = null;
let isCapturingFrame = false;
let connectedSockets = new Set();
let hostFileSockets = new Set();
let clientSocket = null;
let clientFileSocket = null;
let clientOptions = null;
let lastCaptureWarningAt = 0;
let clipboardTimer = null;
let lastClipboardSignature = '';
let discoverySocket = null;
let discoveryTimer = null;
let discoveredHosts = new Map();

const DEFAULT_PORT = 7788;
const DEFAULT_FPS = 90;
const MAX_FPS = 90;
const DEFAULT_QUALITY = 90;
const DEFAULT_RESOLUTION = 'hd2k';
const RESOLUTION_PRESETS = {
  hd1k: 1280,
  hd2k: 2560,
  original: Infinity
};
const AUTH_TIMEOUT_MS = 15000;
const MAX_AUTH_ATTEMPTS = 3;
const PROTOCOL_VERSION = 2;
const PREFERENCES_FILE = 'host-preferences.json';
const MAX_FILE_TRANSFER_BYTES = 500 * 1024 * 1024;
const MAX_CLIPBOARD_IMAGE_BYTES = 4 * 1024 * 1024;
const FILE_TRANSFER_CHUNK_BYTES = 64 * 1024;
const FILE_TRANSFER_BACKPRESSURE_BYTES = 512 * 1024;
const FILE_TRANSFER_SEND_DELAY_MS = 4;
const WEBSOCKET_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const WEBSOCKET_HEARTBEAT_MS = 10_000;
const DISCOVERY_PORT = 47888;
const DISCOVERY_APP = 'openclaw-remote-desktop';

const incomingFileTransfers = new Map();
const outgoingFileTransfers = new Map();
let pendingMouseMoveEvent = null;
let isFlushingMouseMove = false;

mouse.config.autoDelayMs = 0;
mouse.config.mouseSpeed = 0;
keyboard.config.autoDelayMs = 0;

function createWindow() {
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ['screen'] })
      .then((sources) => {
        const selectedSource = sources.find((source) => hostOptions && source.id === hostOptions.displayId) || sources[0];
        if (selectedSource) {
          callback({ video: selectedSource, audio: null });
          return;
        }
        callback({});
      })
      .catch(() => {
        callback({});
      });
  });

  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 860,
    minHeight: 620,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const rendererDir = path.join(__dirname, '../renderer');
  mainWindow.loadFile(path.join(rendererDir, 'index.html'));
  mainWindow.webContents.on('did-finish-load', () => {
    const stylesPath = path.join(rendererDir, 'styles.css');
    if (fs.existsSync(stylesPath)) {
      mainWindow.webContents.insertCSS(fs.readFileSync(stylesPath, 'utf8'));
    }
  });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function createControlOverlayWindow() {
  if (controlOverlayWindow && !controlOverlayWindow.isDestroyed()) {
    return;
  }

  const display = screen.getPrimaryDisplay();
  const width = 260;
  const height = 58;
  controlOverlayWindow = new BrowserWindow({
    width,
    height,
    x: display.workArea.x + display.workArea.width - width - 18,
    y: display.workArea.y + 18,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    transparent: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  controlOverlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  controlOverlayWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`
    <!doctype html>
    <html lang="zh-CN">
      <head>
        <meta charset="UTF-8">
        <style>
          html, body { margin: 0; background: transparent; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
          .bar { height: 50px; margin: 4px; display: flex; align-items: center; gap: 10px; padding: 0 10px 0 14px; border-radius: 14px; color: #fff; background: rgba(18, 22, 30, .9); box-shadow: 0 12px 30px rgba(0, 0, 0, .28); -webkit-app-region: drag; }
          .dot { width: 9px; height: 9px; border-radius: 50%; background: #34d399; box-shadow: 0 0 0 4px rgba(52, 211, 153, .16); }
          .text { flex: 1; font-size: 13px; font-weight: 700; white-space: nowrap; }
          button { height: 30px; border: 0; border-radius: 9px; padding: 0 12px; color: #fff; background: #e5484d; font-weight: 800; cursor: pointer; -webkit-app-region: no-drag; }
        </style>
      </head>
      <body>
        <div class="bar">
          <span class="dot"></span>
          <span class="text">正在被远程控制</span>
          <button id="disconnect" type="button">断开</button>
        </div>
        <script>
          document.getElementById('disconnect').addEventListener('click', () => {
            window.remoteDesktop && window.remoteDesktop.kickClient();
          });
        </script>
      </body>
    </html>
  `)}`);
  controlOverlayWindow.on('closed', () => {
    controlOverlayWindow = null;
  });
}

function closeControlOverlayWindow() {
  if (controlOverlayWindow && !controlOverlayWindow.isDestroyed()) {
    controlOverlayWindow.close();
  }
  controlOverlayWindow = null;
}

function sendFileStatus(side, message, state = 'info') {
  sendToRenderer('file:status', {
    side,
    state,
    message
  });
}

function sendFileTransferStatus(side, transfer, message, state = 'info', progress = null) {
  sendToRenderer('file:status', {
    side,
    state,
    message,
    transfer: transfer ? {
      id: transfer.id,
      name: transfer.name,
      direction: transfer.direction,
      progress
    } : null
  });
}

function sendDiscoveredHosts() {
  const now = Date.now();
  const hosts = Array.from(discoveredHosts.values())
    .filter((host) => now - host.lastSeenAt < 12000)
    .sort((left, right) => right.lastSeenAt - left.lastSeenAt);
  sendToRenderer('lan:hosts', hosts);
}

function discoveryPayload() {
  return {
    app: DISCOVERY_APP,
    type: 'host',
    name: os.hostname(),
    port: hostOptions ? hostOptions.port : DEFAULT_PORT,
    addresses: getLanAddresses(),
    timestamp: Date.now()
  };
}

function broadcastDiscovery(payload = discoveryPayload()) {
  if (!discoverySocket) {
    return;
  }

  try {
    const message = Buffer.from(JSON.stringify(payload));
    discoverySocket.setBroadcast(true);
    discoverySocket.send(message, 0, message.length, DISCOVERY_PORT, '255.255.255.255');
  } catch {
    // Discovery is best-effort; remote control itself does not depend on it.
  }
}

function startDiscovery() {
  if (discoverySocket) {
    return;
  }

  discoverySocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  discoverySocket.on('message', (message, remote) => {
    let payload = null;
    try {
      payload = JSON.parse(message.toString());
    } catch {
      return;
    }

    if (!payload || payload.app !== DISCOVERY_APP) {
      return;
    }

    if (payload.type === 'scan') {
      if (hostOptions) {
        const response = Buffer.from(JSON.stringify(discoveryPayload()));
        discoverySocket.send(response, 0, response.length, DISCOVERY_PORT, remote.address);
      }
      return;
    }

    if (payload.type !== 'host' || !isPrivateIpAddress(remote.address)) {
      return;
    }

    const address = normalizeIpAddress(remote.address);
    discoveredHosts.set(`${address}:${payload.port}`, {
      name: String(payload.name || '远程桌面'),
      address,
      port: Number(payload.port) || DEFAULT_PORT,
      addresses: Array.isArray(payload.addresses) ? payload.addresses.filter(isPrivateIpAddress) : [address],
      lastSeenAt: Date.now()
    });
    sendDiscoveredHosts();
  });
  discoverySocket.on('error', () => {});
  discoverySocket.bind(DISCOVERY_PORT, () => {
    discoverySocket.setBroadcast(true);
  });
}

function startHostDiscovery() {
  startDiscovery();
  stopHostDiscovery();
  broadcastDiscovery();
  discoveryTimer = setInterval(() => broadcastDiscovery(), 2500);
}

function stopHostDiscovery() {
  if (discoveryTimer) {
    clearInterval(discoveryTimer);
    discoveryTimer = null;
  }
}

function privateIpv4Entries() {
  const entries = [];
  const interfaces = os.networkInterfaces();
  for (const values of Object.values(interfaces)) {
    for (const entry of values || []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateIpAddress(entry.address)) {
        entries.push(entry);
      }
    }
  }
  return entries;
}

function subnetCandidates(entry) {
  const parts = entry.address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    return [];
  }

  const prefix = parts.slice(0, 3).join('.');
  const addresses = [];
  for (let last = 1; last <= 254; last += 1) {
    const address = `${prefix}.${last}`;
    if (address !== entry.address) {
      addresses.push(address);
    }
  }
  return addresses;
}

function probeTcpHost(address, port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let finished = false;
    const finish = (open) => {
      if (finished) {
        return;
      }
      finished = true;
      socket.destroy();
      resolve(open);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, address);
  });
}

async function scanTcpLan(port) {
  const candidates = Array.from(new Set(privateIpv4Entries().flatMap(subnetCandidates)));
  const found = [];
  let index = 0;
  const workers = Array.from({ length: Math.min(64, candidates.length) }, async () => {
    while (index < candidates.length) {
      const address = candidates[index];
      index += 1;
      if (await probeTcpHost(address, port)) {
        found.push({
          name: '远程桌面',
          address,
          port,
          addresses: [address],
          lastSeenAt: Date.now(),
          source: 'tcp'
        });
      }
    }
  });

  await Promise.all(workers);
  for (const host of found) {
    discoveredHosts.set(`${host.address}:${host.port}`, host);
  }
  return found;
}

async function requestLanScan(options = {}) {
  const port = Number(options.port) || DEFAULT_PORT;
  startDiscovery();
  broadcastDiscovery({
    app: DISCOVERY_APP,
    type: 'scan',
    name: os.hostname(),
    timestamp: Date.now()
  });
  await scanTcpLan(port);
  sendDiscoveredHosts();
  return Array.from(discoveredHosts.values());
}

function diagnoseConnection(options) {
  const host = String(options && options.host || '').trim();
  const port = Number(options && options.port) || DEFAULT_PORT;
  if (!host) {
    return Promise.resolve({ ok: false, message: '请先输入被控端 IP' });
  }

  if (!isPrivateIpAddress(host)) {
    return Promise.resolve({ ok: false, message: '当前只允许诊断局域网、本机或 Tailscale/ZeroTier 私有地址' });
  }

  return new Promise((resolve) => {
    const socket = new net.Socket();
    let finished = false;
    const finish = (ok, message) => {
      if (finished) {
        return;
      }
      finished = true;
      socket.destroy();
      resolve({ ok, message });
    };

    socket.setTimeout(2500);
    socket.once('connect', () => finish(true, `端口 ${port} 可连接，网络通路正常`));
    socket.once('timeout', () => finish(false, `连接超时：请确认对方已启动被控端，且防火墙允许端口 ${port}`));
    socket.once('error', (error) => {
      const hint = error.code === 'ECONNREFUSED'
        ? `端口 ${port} 被拒绝：对方可能没启动被控端或端口不一致`
        : `连接失败：${error.message}`;
      finish(false, hint);
    });
    socket.connect(port, host);
  });
}

function preferencesPath() {
  return path.join(app.getPath('userData'), PREFERENCES_FILE);
}

function encryptPreferenceText(text) {
  if (!text) {
    return '';
  }

  if (safeStorage.isEncryptionAvailable()) {
    return `safe:${safeStorage.encryptString(text).toString('base64')}`;
  }

  return `plain:${Buffer.from(text, 'utf8').toString('base64')}`;
}

function decryptPreferenceText(value) {
  if (!value) {
    return '';
  }

  try {
    if (value.startsWith('safe:') && safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(value.slice(5), 'base64'));
    }

    if (value.startsWith('plain:')) {
      return Buffer.from(value.slice(6), 'base64').toString('utf8');
    }
  } catch {
    return '';
  }

  return '';
}

function loadHostPreferences() {
  try {
    const raw = JSON.parse(fs.readFileSync(preferencesPath(), 'utf8'));
    return {
      fixedPassword: Boolean(raw.fixedPassword),
      password: decryptPreferenceText(raw.password),
      allowedIps: typeof raw.allowedIps === 'string' ? raw.allowedIps : '',
      port: Number(raw.port) || DEFAULT_PORT
    };
  } catch {
    return {
      fixedPassword: false,
      password: '',
      allowedIps: '',
      port: DEFAULT_PORT
    };
  }
}

function saveHostPreferences(preferences) {
  const data = {
    fixedPassword: Boolean(preferences.fixedPassword),
    password: preferences.fixedPassword ? encryptPreferenceText(String(preferences.password || '')) : '',
    allowedIps: String(preferences.allowedIps || ''),
    port: Number(preferences.port) || DEFAULT_PORT
  };
  fs.writeFileSync(preferencesPath(), JSON.stringify(data, null, 2));
  return loadHostPreferences();
}

function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];

  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateIpAddress(entry.address)) {
        addresses.push(entry.address);
      }
    }
  }

  return addresses;
}

function normalizeIpAddress(address) {
  if (!address) {
    return '';
  }

  if (address.startsWith('::ffff:')) {
    return address.slice(7);
  }

  return address;
}

function isPrivateIpAddress(address) {
  const ip = normalizeIpAddress(address);
  if (ip === '::1' || ip === 'localhost') {
    return true;
  }

  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }

  const [first, second] = parts;
  return (
    first === 10 ||
    first === 127 ||
    first === 169 && second === 254 ||
    first === 172 && second >= 16 && second <= 31 ||
    first === 192 && second === 168 ||
    first === 100 && second >= 64 && second <= 127
  );
}

function parseAllowedIps(value) {
  return String(value || '')
    .split(/[\s,，;；]+/)
    .map((entry) => normalizeIpAddress(entry.trim()))
    .filter(Boolean);
}

function safeJson(data) {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

function randomToken(bytes = 18) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function deriveSecret(password, salt) {
  return crypto.scryptSync(password, salt, 32);
}

function hmacHex(key, value) {
  return crypto.createHmac('sha256', key).update(value).digest('hex');
}

function deriveSessionKey(secret, challenge) {
  return crypto.createHmac('sha256', secret).update(`session:${challenge}`).digest();
}

function timingSafeEqualHex(left, right) {
  try {
    const leftBuffer = Buffer.from(left, 'hex');
    const rightBuffer = Buffer.from(right, 'hex');
    return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
  } catch {
    return false;
  }
}

function encryptPayload(sessionKey, payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', sessionKey, iv);
  const plaintext = Buffer.from(JSON.stringify(payload));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    type: 'secure',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64')
  };
}

function decryptPayload(sessionKey, message) {
  if (!message || message.type !== 'secure' || !message.iv || !message.tag || !message.data) {
    return null;
  }

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', sessionKey, Buffer.from(message.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(message.tag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(message.data, 'base64')),
      decipher.final()
    ]);
    return JSON.parse(decrypted.toString());
  } catch {
    return null;
  }
}

function sendSecure(socket, payload) {
  if (socket && socket.readyState === WebSocket.OPEN && socket.sessionKey) {
    socket.send(JSON.stringify(encryptPayload(socket.sessionKey, payload)));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function enableTcpLowLatency(socket) {
  if (socket && socket._socket && typeof socket._socket.setNoDelay === 'function') {
    socket._socket.setNoDelay(true);
    if (typeof socket._socket.setKeepAlive === 'function') {
      socket._socket.setKeepAlive(true, 10_000);
    }
  }
}

function attachWebSocketHeartbeat(socket, side) {
  socket.isAlive = true;
  socket.on('pong', () => {
    socket.isAlive = true;
  });

  socket.heartbeatTimer = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) {
      clearInterval(socket.heartbeatTimer);
      return;
    }

    if (!socket.isAlive) {
      socket.closeReason = '连接心跳超时';
      socket.terminate();
      sendFileStatus(side, '连接心跳超时，请重新连接后再传文件', 'error');
      return;
    }

    socket.isAlive = false;
    socket.ping();
  }, WEBSOCKET_HEARTBEAT_MS);

  socket.on('close', () => {
    if (socket.heartbeatTimer) {
      clearInterval(socket.heartbeatTimer);
      socket.heartbeatTimer = null;
    }
  });
}

function startClipboardLoop() {
  if (clipboardTimer) {
    return;
  }

  lastClipboardSignature = currentClipboardSnapshot().signature;
  clipboardTimer = setInterval(syncClipboardIfNeeded, 700);
}

function stopClipboardLoopIfIdle() {
  const hostActive = hostOptions && hostOptions.syncClipboard && connectedSockets.size > 0;
  const clientActive = clientOptions && clientOptions.syncClipboard && clientSocket;
  if (hostActive || clientActive || !clipboardTimer) {
    return;
  }

  clearInterval(clipboardTimer);
  clipboardTimer = null;
}

function syncClipboardIfNeeded() {
  const snapshot = currentClipboardSnapshot();
  if (!snapshot || snapshot.signature === lastClipboardSignature) {
    return;
  }

  lastClipboardSignature = snapshot.signature;
  broadcastClipboard(snapshot);
}

function currentClipboardSnapshot() {
  const image = clipboard.readImage();
  if (image && !image.isEmpty()) {
    const png = image.toPNG();
    if (png.length <= MAX_CLIPBOARD_IMAGE_BYTES) {
      return {
        kind: 'image',
        mime: 'image/png',
        data: png.toString('base64'),
        signature: `image:${crypto.createHash('sha256').update(png).digest('hex')}`
      };
    }
    return {
      kind: 'ignored',
      signature: `image-too-large:${crypto.createHash('sha256').update(png).digest('hex')}`
    };
  }

  const text = clipboard.readText();
  return {
    kind: 'text',
    text,
    signature: `text:${crypto.createHash('sha256').update(text).digest('hex')}`
  };
}

function broadcastClipboard(snapshot) {
  if (!snapshot || !['text', 'image'].includes(snapshot.kind)) {
    return;
  }

  if (hostOptions && hostOptions.syncClipboard) {
    for (const socket of connectedSockets) {
      if (socket.readyState === WebSocket.OPEN && socket.isAuthed) {
        sendSecure(socket, { type: 'clipboard', clipboard: snapshot, text: snapshot.kind === 'text' ? snapshot.text : undefined });
      }
    }
  }

  if (clientOptions && clientOptions.syncClipboard && clientSocket && clientSocket.readyState === WebSocket.OPEN && clientSocket.sessionKey) {
    sendSecure(clientSocket, { type: 'clipboard', clipboard: snapshot, text: snapshot.kind === 'text' ? snapshot.text : undefined });
  }
}

function applyRemoteClipboard(payload) {
  if (payload && payload.kind === 'image') {
    if (typeof payload.data !== 'string') {
      return;
    }
    const buffer = Buffer.from(payload.data, 'base64');
    if (!buffer.length || buffer.length > MAX_CLIPBOARD_IMAGE_BYTES) {
      return;
    }
    const image = nativeImage.createFromBuffer(buffer);
    if (image.isEmpty()) {
      return;
    }
    const signature = `image:${crypto.createHash('sha256').update(buffer).digest('hex')}`;
    if (signature === lastClipboardSignature) {
      return;
    }
    clipboard.writeImage(image);
    lastClipboardSignature = signature;
    return;
  }

  const text = typeof payload === 'string' ? payload : payload && payload.text;
  if (typeof text !== 'string' || text.length > 1_000_000 || text === clipboard.readText()) {
    return;
  }

  clipboard.writeText(text);
  lastClipboardSignature = `text:${crypto.createHash('sha256').update(text).digest('hex')}`;
}

function activeHostSocket() {
  for (const socket of connectedSockets) {
    if (socket.readyState === WebSocket.OPEN && socket.isAuthed) {
      return socket;
    }
  }

  return null;
}

function activeHostFileSocket() {
  for (const socket of hostFileSockets) {
    if (socket.readyState === WebSocket.OPEN && socket.isAuthed && socket.sessionKey) {
      return socket;
    }
  }

  return null;
}

function connectedClientSocket() {
  return clientSocket && clientSocket.readyState === WebSocket.OPEN && clientSocket.sessionKey
    ? clientSocket
    : null;
}

function connectedClientFileSocket() {
  return clientFileSocket && clientFileSocket.readyState === WebSocket.OPEN && clientFileSocket.sessionKey
    ? clientFileSocket
    : null;
}

function ensureTransferSocket(side, socket) {
  if (socket && socket.readyState === WebSocket.OPEN && socket.sessionKey) {
    return true;
  }

  sendFileStatus(side, side === 'host'
    ? '控制端已断开，请重新连接后再发送文件'
    : '被控端已断开，请重新连接后再发送文件',
  'error');
  return false;
}

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function safeTransferFileName(name) {
  return path.basename(String(name || 'remote-file')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'remote-file';
}

function transferSenderSide(receiverSide) {
  return receiverSide === 'host' ? 'client' : 'host';
}

function sendTransferAck(replySocket, file, state, message, progress = null) {
  if (!replySocket || !file || typeof file.id !== 'string') {
    return;
  }

  sendSecure(replySocket, {
    type: 'file-transfer-status',
    file: {
      id: file.id,
      state,
      progress,
      message
    }
  });
}

async function sendFileFromPath(side, filePath) {
  const senderSide = side === 'host' ? 'host' : 'client';
  const socket = senderSide === 'host'
    ? activeHostFileSocket() || activeHostSocket()
    : connectedClientFileSocket() || connectedClientSocket();
  if (!ensureTransferSocket(senderSide, socket)) {
    return false;
  }

  const stats = fs.statSync(filePath);
  if (!stats.isFile()) {
    throw new Error('只能发送单个文件');
  }

  if (stats.size > MAX_FILE_TRANSFER_BYTES) {
    throw new Error(`文件太大，当前第一版限制 ${formatBytes(MAX_FILE_TRANSFER_BYTES)} 以内`);
  }

  const fileName = safeTransferFileName(path.basename(filePath));
  const transferId = randomToken(12);
  const transfer = {
    id: transferId,
    name: fileName,
    side: senderSide,
    direction: 'send',
    socket,
    canceled: false
  };
  outgoingFileTransfers.set(transferKey(senderSide, transferId), transfer);
  sendFileTransferStatus(senderSide, transfer, `正在发送 ${fileName}（0%）`, 'sending', 0);
  if (!ensureTransferSocket(senderSide, socket)) {
    outgoingFileTransfers.delete(transferKey(senderSide, transferId));
    return false;
  }
  sendSecure(socket, {
    type: 'file-transfer-start',
    file: {
      id: transferId,
      name: fileName,
      size: stats.size
    }
  });

  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.alloc(FILE_TRANSFER_CHUNK_BYTES);
  let offset = 0;
  let lastProgress = 0;
  const startedAt = Date.now();

  try {
    while (offset < stats.size) {
      if (transfer.canceled) {
        sendSecure(socket, {
          type: 'file-transfer-cancel',
          file: {
            id: transferId,
            name: fileName
          }
        });
        sendFileTransferStatus(senderSide, transfer, `已取消发送：${fileName}`, 'canceled', lastProgress);
        return false;
      }

      if (!ensureTransferSocket(senderSide, socket)) {
        return false;
      }

      const bytesRead = fs.readSync(fd, buffer, 0, Math.min(buffer.length, stats.size - offset), offset);
      if (!bytesRead) {
        break;
      }

      while (socket.bufferedAmount > FILE_TRANSFER_BACKPRESSURE_BYTES) {
        if (transfer.canceled) {
          break;
        }
        if (!ensureTransferSocket(senderSide, socket)) {
          return false;
        }
        await sleep(8);
      }
      if (transfer.canceled) {
        continue;
      }

      sendSecure(socket, {
        type: 'file-transfer-chunk',
        file: {
          id: transferId,
          offset,
          data: buffer.subarray(0, bytesRead).toString('base64')
        }
      });

      offset += bytesRead;
      const progress = Math.floor(offset / stats.size * 100);
      if (progress >= lastProgress + 10 || progress === 100) {
        lastProgress = progress;
        const seconds = Math.max(0.1, (Date.now() - startedAt) / 1000);
        const speedText = `${formatBytes(offset / seconds)}/s`;
        const remainingSeconds = Math.max(0, Math.round((stats.size - offset) / Math.max(1, offset / seconds)));
        sendFileTransferStatus(senderSide, transfer, `正在发送 ${fileName}（${progress}% · ${speedText} · 剩余约 ${remainingSeconds}s）`, 'sending', progress);
      }

      await sleep(FILE_TRANSFER_SEND_DELAY_MS);
    }
  } finally {
    fs.closeSync(fd);
    outgoingFileTransfers.delete(transferKey(senderSide, transferId));
  }

  if (!ensureTransferSocket(senderSide, socket)) {
    return false;
  }

  sendSecure(socket, {
    type: 'file-transfer-end',
    file: {
      id: transferId
    }
  });
  sendFileTransferStatus(senderSide, transfer, `已发送 ${fileName}，等待对方保存（${formatBytes(stats.size)}）`, 'success', 100);
  return true;
}

async function sendFileFromSide(side) {
  const senderSide = side === 'host' ? 'host' : 'client';
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择要发送的文件',
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths.length) {
    sendFileStatus(senderSide, '已取消发送');
    return false;
  }

  return sendFileFromPath(senderSide, result.filePaths[0]);
}

async function receiveFile(side, file, replySocket = null) {
  if (!file || typeof file.name !== 'string' || typeof file.data !== 'string' && !Buffer.isBuffer(file.buffer)) {
    sendFileStatus(side, '收到的文件数据无效', 'error');
    sendTransferAck(replySocket, file, 'error', '收到的文件数据无效');
    return;
  }

  const fileName = safeTransferFileName(file.name);
  const expectedSize = Number(file.size) || 0;
  if (expectedSize > MAX_FILE_TRANSFER_BYTES) {
    sendFileStatus(side, `收到的文件超过大小限制：${fileName}`, 'error');
    sendTransferAck(replySocket, file, 'error', `收到的文件超过大小限制：${fileName}`);
    return;
  }

  const data = Buffer.isBuffer(file.buffer) ? file.buffer : Buffer.from(file.data, 'base64');
  if (data.length > MAX_FILE_TRANSFER_BYTES || expectedSize && data.length !== expectedSize) {
    sendFileStatus(side, `文件校验失败：${fileName}`, 'error');
    sendTransferAck(replySocket, file, 'error', `文件校验失败：${fileName}`);
    return;
  }

  sendTransferAck(replySocket, file, 'saving', `对方正在选择保存位置：${fileName}`, 100);

  const result = await dialog.showSaveDialog(mainWindow, {
    title: '保存远程发送的文件',
    defaultPath: fileName,
    buttonLabel: '保存'
  });
  if (result.canceled || !result.filePath) {
    sendFileStatus(side, `已取消保存：${fileName}`);
    sendTransferAck(replySocket, file, 'canceled', `对方已取消保存：${fileName}`);
    return;
  }

  fs.writeFileSync(result.filePath, data);
  sendFileStatus(side, `已保存 ${fileName}（${formatBytes(data.length)}）`, 'success');
  sendTransferAck(replySocket, file, 'saved', `对方已保存 ${fileName}（${formatBytes(data.length)}）`, 100);
}

function transferKey(side, id) {
  return `${side}:${id}`;
}

function clearIncomingTransfers(side) {
  for (const key of incomingFileTransfers.keys()) {
    if (key.startsWith(`${side}:`)) {
      incomingFileTransfers.delete(key);
    }
  }
  for (const key of outgoingFileTransfers.keys()) {
    if (key.startsWith(`${side}:`)) {
      outgoingFileTransfers.delete(key);
    }
  }
}

function receiveFileStart(side, file, replySocket = null) {
  if (!file || typeof file.id !== 'string' || typeof file.name !== 'string') {
    sendFileStatus(side, '收到的文件信息无效', 'error');
    sendTransferAck(replySocket, file, 'error', '收到的文件信息无效');
    return;
  }

  const size = Number(file.size) || 0;
  if (size < 0 || size > MAX_FILE_TRANSFER_BYTES) {
    sendFileStatus(side, `收到的文件超过大小限制：${safeTransferFileName(file.name)}`, 'error');
    sendTransferAck(replySocket, file, 'error', `收到的文件超过大小限制：${safeTransferFileName(file.name)}`);
    return;
  }

  const key = transferKey(side, file.id);
  const transfer = {
    id: file.id,
    name: safeTransferFileName(file.name),
    side,
    direction: 'receive',
    replySocket,
    size,
    received: 0,
    chunks: [],
    lastProgress: 0,
    startedAt: Date.now()
  };
  incomingFileTransfers.set(key, transfer);
  sendFileTransferStatus(side, transfer, `正在接收 ${safeTransferFileName(file.name)}（0%）`, 'receiving', 0);
  sendTransferAck(replySocket, file, 'receiving', `对方正在接收 ${safeTransferFileName(file.name)}（0%）`, 0);
}

function receiveFileChunk(side, file, replySocket = null) {
  if (!file || typeof file.id !== 'string' || typeof file.data !== 'string') {
    return;
  }

  const key = transferKey(side, file.id);
  const transfer = incomingFileTransfers.get(key);
  if (!transfer) {
    return;
  }

  const chunk = Buffer.from(file.data, 'base64');
  transfer.received += chunk.length;
  if (transfer.received > transfer.size || transfer.received > MAX_FILE_TRANSFER_BYTES) {
    incomingFileTransfers.delete(key);
    sendFileStatus(side, `文件接收超出预期大小：${transfer.name}`, 'error');
    sendTransferAck(replySocket, file, 'error', `文件接收超出预期大小：${transfer.name}`);
    return;
  }

  transfer.chunks.push(chunk);
  const progress = Math.floor(transfer.received / transfer.size * 100);
  if (progress >= transfer.lastProgress + 10 || progress === 100) {
    transfer.lastProgress = progress;
    const seconds = Math.max(0.1, (Date.now() - transfer.startedAt) / 1000);
    const speedText = `${formatBytes(transfer.received / seconds)}/s`;
    const remainingSeconds = Math.max(0, Math.round((transfer.size - transfer.received) / Math.max(1, transfer.received / seconds)));
    sendFileTransferStatus(side, transfer, `正在接收 ${transfer.name}（${progress}% · ${speedText} · 剩余约 ${remainingSeconds}s）`, 'receiving', progress);
    sendTransferAck(replySocket, file, 'receiving', `对方正在接收 ${transfer.name}（${progress}% · ${speedText}）`, progress);
  }
}

async function receiveFileEnd(side, file, replySocket = null) {
  if (!file || typeof file.id !== 'string') {
    return;
  }

  const key = transferKey(side, file.id);
  const transfer = incomingFileTransfers.get(key);
  if (!transfer) {
    return;
  }

  incomingFileTransfers.delete(key);
  if (transfer.received !== transfer.size) {
    sendFileStatus(side, `文件接收不完整：${transfer.name}`, 'error');
    sendTransferAck(replySocket, file, 'error', `文件接收不完整：${transfer.name}`);
    return;
  }

  await receiveFile(side, {
    id: file.id,
    name: transfer.name,
    size: transfer.size,
    buffer: Buffer.concat(transfer.chunks, transfer.size)
  }, replySocket);
}

function receiveFileCancel(side, file, replySocket = null) {
  if (!file || typeof file.id !== 'string') {
    return;
  }

  const key = transferKey(side, file.id);
  const transfer = incomingFileTransfers.get(key);
  incomingFileTransfers.delete(key);
  const fileName = transfer ? transfer.name : safeTransferFileName(file.name);
  sendFileTransferStatus(side, transfer || {
    id: file.id,
    name: fileName,
    direction: 'receive'
  }, `对方已取消传输：${fileName}`, 'canceled');
  sendTransferAck(replySocket, file, 'canceled', `对方已取消传输：${fileName}`);
}

function cancelFileTransfer(side) {
  const localSide = side === 'host' ? 'host' : 'client';
  const outgoing = Array.from(outgoingFileTransfers.values()).find((transfer) => transfer.side === localSide);
  if (outgoing) {
    outgoing.canceled = true;
    sendFileTransferStatus(localSide, outgoing, `正在取消发送：${outgoing.name}`, 'canceling');
    return true;
  }

  const incoming = Array.from(incomingFileTransfers.values()).find((transfer) => transfer.side === localSide);
  if (incoming) {
    incomingFileTransfers.delete(transferKey(localSide, incoming.id));
    sendTransferAck(incoming.replySocket, incoming, 'canceled', `对方已取消接收：${incoming.name}`);
    sendSecure(incoming.replySocket, {
      type: 'file-transfer-cancel',
      file: {
        id: incoming.id,
        name: incoming.name
      }
    });
    sendFileTransferStatus(localSide, incoming, `已取消接收：${incoming.name}`, 'canceled');
    return true;
  }

  sendFileStatus(localSide, '当前没有正在传输的文件');
  return false;
}

function handleTransferStatus(localSide, file) {
  if (!file || typeof file.message !== 'string') {
    return;
  }

  if (typeof file.id === 'string' && ['canceled', 'error', 'saved'].includes(file.state)) {
    const outgoing = outgoingFileTransfers.get(transferKey(localSide, file.id));
    if (outgoing && file.state === 'canceled') {
      outgoing.canceled = true;
    }
    outgoingFileTransfers.delete(transferKey(localSide, file.id));
  }
  sendFileStatus(localSide, file.message, file.state === 'error' ? 'error' : 'info');
}

async function captureAndSendFrame() {
  if (!connectedSockets.size || isCapturingFrame) {
    return;
  }

  isCapturingFrame = true;
  try {
    const frame = await captureScreenFrame();
    for (const socket of connectedSockets) {
      if (socket.readyState === WebSocket.OPEN && socket.isAuthed) {
        sendSecure(socket, {
          type: 'frame',
          timestamp: Date.now(),
          format: 'jpeg',
          data: frame.data.toString('base64'),
          screenWidth: frame.screenWidth,
          screenHeight: frame.screenHeight,
          frameWidth: frame.frameWidth,
          frameHeight: frame.frameHeight
        });
      }
    }
  } catch (error) {
    sendToRenderer('host:status', {
      state: 'error',
      message: `截图失败：${error.message}`
    });
  } finally {
    isCapturingFrame = false;
  }
}

async function captureScreenFrame() {
  const display = screen.getPrimaryDisplay();
  const screenSize = getScreenControlSize(display);
  const captureSize = getCaptureSize(screenSize.width, screenSize.height);

  try {
    const screenAccess = systemPreferences.getMediaAccessStatus('screen');
    if (process.platform === 'darwin' && screenAccess !== 'granted') {
      throw new Error('macOS 未授予屏幕录制权限。请在系统设置 -> 隐私与安全性 -> 屏幕录制中允许 Electron。');
    }

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: captureSize.width,
        height: captureSize.height
      }
    });

    const source = sources[0];
    if (source && !source.thumbnail.isEmpty()) {
      if (looksBlank(source.thumbnail)) {
        warnCaptureOnce('截图返回黑屏。macOS 通常需要在“屏幕录制”权限里允许 Electron，然后重启应用。');
      }
      return buildFrame(source.thumbnail, screenSize);
    }
  } catch (error) {
    if (error.message && error.message.includes('屏幕录制权限')) {
      throw error;
    }
    // Fall through to screenshot-desktop for platforms where it works better.
  }

  const image = await screenshot({ format: 'jpg', quality: hostOptions.quality });
  return {
    data: Buffer.isBuffer(image) ? image : Buffer.from(image),
    screenWidth: screenSize.width,
    screenHeight: screenSize.height,
    frameWidth: screenSize.width,
    frameHeight: screenSize.height
  };
}

function getScreenControlSize(display) {
  return {
    width: Math.max(1, Math.round(display.size.width)),
    height: Math.max(1, Math.round(display.size.height))
  };
}

function getCaptureSize(width, height) {
  const maxEdge = RESOLUTION_PRESETS[hostOptions.resolution] || RESOLUTION_PRESETS.hd1k;
  if (!Number.isFinite(maxEdge)) {
    return { width, height };
  }

  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  };
}

function buildFrame(image, screenSize) {
  const resizedImage = resizeImageToPreset(image);
  const size = resizedImage.getSize();
  return {
    data: resizedImage.toJPEG(hostOptions.quality),
    screenWidth: screenSize.width,
    screenHeight: screenSize.height,
    frameWidth: size.width,
    frameHeight: size.height
  };
}

function resizeImageToPreset(image) {
  const maxEdge = RESOLUTION_PRESETS[hostOptions.resolution] || RESOLUTION_PRESETS.hd1k;
  const size = image.getSize();
  if (!Number.isFinite(maxEdge) || Math.max(size.width, size.height) <= maxEdge) {
    return image;
  }

  const scale = maxEdge / Math.max(size.width, size.height);
  return image.resize({
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale))
  });
}

function looksBlank(image) {
  const bitmap = image.resize({ width: 24, height: 14 }).toBitmap();
  if (!bitmap.length) {
    return true;
  }

  let brightPixels = 0;
  for (let index = 0; index < bitmap.length; index += 4) {
    const blue = bitmap[index];
    const green = bitmap[index + 1];
    const red = bitmap[index + 2];
    if (red + green + blue > 36) {
      brightPixels += 1;
    }
  }

  return brightPixels < 4;
}

function warnCaptureOnce(message) {
  const now = Date.now();
  if (now - lastCaptureWarningAt < 5000) {
    return;
  }

  lastCaptureWarningAt = now;
  sendToRenderer('host:status', {
    state: 'warning',
    message
  });
}

function startFrameLoop() {
  stopFrameLoop();
  const interval = Math.max(1000 / MAX_FPS, 1000 / hostOptions.fps);
  frameTimer = setInterval(captureAndSendFrame, interval);
}

function stopFrameLoop() {
  if (frameTimer) {
    clearInterval(frameTimer);
    frameTimer = null;
  }
}

async function handleMouseEvent(event) {
  if (!event || typeof event.x !== 'number' || typeof event.y !== 'number') {
    return;
  }

  const button = event.button === 'right' ? Button.RIGHT : event.button === 'middle' ? Button.MIDDLE : Button.LEFT;
  const bounds = hostOptions && hostOptions.captureBounds ? hostOptions.captureBounds : { x: 0, y: 0 };
  const point = new Point(Math.round(event.x + bounds.x), Math.round(event.y + bounds.y));

  if (event.event === 'move') {
    queueMouseMove(point);
    return;
  }

  if (event.event === 'down') {
    await mouse.setPosition(point);
    await mouse.pressButton(button);
    return;
  }

  if (event.event === 'up') {
    await mouse.setPosition(point);
    await mouse.releaseButton(button);
    return;
  }

  if (event.event === 'wheel') {
    await mouse.setPosition(point);
    const verticalSteps = wheelSteps(event.deltaY, event.deltaMode);
    const horizontalSteps = wheelSteps(event.deltaX, event.deltaMode);

    if (verticalSteps > 0) {
      await mouse.scrollDown(verticalSteps);
    } else if (verticalSteps < 0) {
      await mouse.scrollUp(Math.abs(verticalSteps));
    }

    if (horizontalSteps > 0) {
      await mouse.scrollRight(horizontalSteps);
    } else if (horizontalSteps < 0) {
      await mouse.scrollLeft(Math.abs(horizontalSteps));
    }
  }
}

function queueMouseMove(point) {
  pendingMouseMoveEvent = point;
  if (isFlushingMouseMove) {
    return;
  }

  isFlushingMouseMove = true;
  setImmediate(flushLatestMouseMove);
}

async function flushLatestMouseMove() {
  const point = pendingMouseMoveEvent;
  pendingMouseMoveEvent = null;

  if (point) {
    await mouse.setPosition(point).catch(() => {});
  }

  if (pendingMouseMoveEvent) {
    setImmediate(flushLatestMouseMove);
    return;
  }

  isFlushingMouseMove = false;
}

function wheelSteps(delta, deltaMode = 0) {
  if (!Number.isFinite(delta) || delta === 0) {
    return 0;
  }

  const direction = delta > 0 ? 1 : -1;
  const modeMultiplier = deltaMode === 1 ? 18 : deltaMode === 2 ? 720 : 1;
  const absoluteDelta = Math.abs(delta) * modeMultiplier;
  const baseSteps = absoluteDelta < 10
    ? 1
    : Math.ceil(absoluteDelta / 8);
  return direction * Math.min(80, Math.max(1, baseSteps));
}

const keyMap = new Map([
  ['Enter', Key.Enter],
  ['Escape', Key.Escape],
  ['Backspace', Key.Backspace],
  ['Tab', Key.Tab],
  ['Space', Key.Space],
  ['ArrowUp', Key.Up],
  ['ArrowDown', Key.Down],
  ['ArrowLeft', Key.Left],
  ['ArrowRight', Key.Right],
  ['Delete', Key.Delete],
  ['Home', Key.Home],
  ['End', Key.End],
  ['PageUp', Key.PageUp],
  ['PageDown', Key.PageDown],
  ['Control', Key.LeftControl],
  ['Shift', Key.LeftShift],
  ['Alt', Key.LeftAlt],
  ['Meta', process.platform === 'darwin' ? Key.LeftSuper : Key.LeftWin]
]);

const codeKeyMap = new Map([
  ['Backquote', Key.Grave],
  ['Minus', Key.Minus],
  ['Equal', Key.Equal],
  ['BracketLeft', Key.LeftBracket],
  ['BracketRight', Key.RightBracket],
  ['Backslash', Key.Backslash],
  ['Semicolon', Key.Semicolon],
  ['Quote', Key.Quote],
  ['Comma', Key.Comma],
  ['Period', Key.Period],
  ['Slash', Key.Slash],
  ['Insert', Key.Insert],
  ['Delete', Key.Delete],
  ['Home', Key.Home],
  ['End', Key.End],
  ['PageUp', Key.PageUp],
  ['PageDown', Key.PageDown],
  ['NumpadAdd', Key.Add],
  ['NumpadSubtract', Key.Subtract],
  ['NumpadMultiply', Key.Multiply],
  ['NumpadDivide', Key.Divide],
  ['NumpadDecimal', Key.Decimal],
  ['NumpadEnter', Key.Enter],
  ['ControlLeft', Key.LeftControl],
  ['ControlRight', Key.RightControl],
  ['ShiftLeft', Key.LeftShift],
  ['ShiftRight', Key.RightShift],
  ['AltLeft', Key.LeftAlt],
  ['AltRight', Key.RightAlt],
  ['MetaLeft', process.platform === 'darwin' ? Key.LeftSuper : Key.LeftWin],
  ['MetaRight', process.platform === 'darwin' ? Key.RightSuper : Key.RightWin],
  ['PrintScreen', Key.Print],
  ['CapsLock', Key.CapsLock],
  ['NumLock', Key.NumLock],
  ['ScrollLock', Key.ScrollLock]
]);

for (let index = 1; index <= 24; index += 1) {
  codeKeyMap.set(`F${index}`, Key[`F${index}`]);
}

for (let index = 0; index <= 9; index += 1) {
  codeKeyMap.set(`Digit${index}`, Key[`Num${index}`]);
  codeKeyMap.set(`Numpad${index}`, Key[`NumPad${index}`]);
}

function keyFromEvent(event) {
  if (!event || !event.key) {
    return null;
  }

  if (event.code && codeKeyMap.has(event.code)) {
    return codeKeyMap.get(event.code);
  }

  if (keyMap.has(event.key)) {
    return keyMap.get(event.key);
  }

  if (/^[a-z]$/i.test(event.key)) {
    return Key[event.key.toUpperCase()] || null;
  }

  if (/^[0-9]$/.test(event.key)) {
    return Key[`Num${event.key}`] || null;
  }

  return null;
}

async function handleShortcut(payload) {
  const shortcut = payload && payload.shortcut;
  const commandKey = process.platform === 'darwin' ? Key.LeftCmd : Key.LeftControl;
  if (shortcut === 'ctrl-alt-del') {
    await keyboard.pressKey(Key.LeftControl, Key.LeftAlt, Key.Delete);
    await keyboard.releaseKey(Key.LeftControl, Key.LeftAlt, Key.Delete);
  } else if (shortcut === 'alt-tab') {
    await keyboard.pressKey(Key.LeftAlt, Key.Tab);
    await keyboard.releaseKey(Key.LeftAlt, Key.Tab);
  } else if (shortcut === 'win') {
    const winKey = process.platform === 'darwin' ? Key.LeftSuper : Key.LeftWin;
    await keyboard.pressKey(winKey);
    await keyboard.releaseKey(winKey);
  } else if (shortcut === 'copy') {
    await keyboard.pressKey(commandKey, Key.C);
    await keyboard.releaseKey(commandKey, Key.C);
  } else if (shortcut === 'paste') {
    await keyboard.pressKey(commandKey, Key.V);
    await keyboard.releaseKey(commandKey, Key.V);
  } else if (shortcut === 'screenshot') {
    await keyboard.pressKey(Key.Print);
    await keyboard.releaseKey(Key.Print);
  } else if (shortcut === 'lock') {
    if (process.platform === 'darwin') {
      await keyboard.pressKey(Key.LeftControl, Key.LeftCmd, Key.Q);
      await keyboard.releaseKey(Key.LeftControl, Key.LeftCmd, Key.Q);
    } else {
      await keyboard.pressKey(Key.LeftWin, Key.L);
      await keyboard.releaseKey(Key.LeftWin, Key.L);
    }
  } else if (shortcut === 'task-manager') {
    await keyboard.pressKey(Key.LeftControl, Key.LeftShift, Key.Escape);
    await keyboard.releaseKey(Key.LeftControl, Key.LeftShift, Key.Escape);
  }
}

async function handleKeyboardEvent(event) {
  const key = keyFromEvent(event);
  if (!key) {
    return;
  }

  if (event.event === 'down') {
    await keyboard.pressKey(key);
  } else if (event.event === 'up') {
    await keyboard.releaseKey(key);
  }
}

function stopHost() {
  stopFrameLoop();

  for (const socket of connectedSockets) {
    socket.close();
  }
  connectedSockets.clear();

  for (const socket of hostFileSockets) {
    socket.close();
  }
  hostFileSockets.clear();

  if (hostServer) {
    hostServer.close();
    hostServer = null;
  }

  sendToRenderer('host:status', {
    state: 'stopped',
    message: '被控端已停止'
  });
  closeControlOverlayWindow();
  sendToRenderer('host:signal', { kind: 'stop' });
  hostOptions = null;
  stopHostDiscovery();
  stopClipboardLoopIfIdle();
}

async function confirmRemoteConnection(remoteAddress) {
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['允许', '拒绝'],
    defaultId: 1,
    cancelId: 1,
    title: '远程控制请求',
    message: '是否允许这台设备控制你的电脑？',
    detail: `来源：${remoteAddress}\n只允许你认识并信任的设备连接。`
  });

  return result.response === 0;
}

function startHost(options) {
  stopHost();

  const port = Number(options.port) || DEFAULT_PORT;
  const password = String(options.password || '').trim();

  if (!password) {
    throw new Error('必须设置连接密码');
  }

  hostOptions = {
    port,
    password,
    fps: clampNumber(options.fps, 1, MAX_FPS, DEFAULT_FPS),
    quality: clampNumber(options.quality, 25, 95, DEFAULT_QUALITY),
    resolution: Object.hasOwn(RESOLUTION_PRESETS, options.resolution) ? options.resolution : DEFAULT_RESOLUTION,
    displayId: String(options.displayId || 'primary'),
    lowLatency: options.lowLatency === true,
    syncClipboard: options.syncClipboard !== false,
    allowedIps: parseAllowedIps(options.allowedIps),
    requireApproval: options.requireApproval === true
  };
  startClipboardLoop();
  startHostDiscovery();

  hostServer = new WebSocket.Server({
    host: '0.0.0.0',
    port,
    perMessageDeflate: false,
    maxPayload: WEBSOCKET_MAX_PAYLOAD_BYTES
  });

  hostServer.on('connection', (socket) => {
    enableTcpLowLatency(socket);
    attachWebSocketHeartbeat(socket, 'host');
    const remoteAddress = normalizeIpAddress(socket._socket.remoteAddress);
    if (!isPrivateIpAddress(remoteAddress)) {
      socket.send(JSON.stringify({ type: 'network_rejected' }));
      socket.close();
      sendToRenderer('host:status', {
        state: 'rejected',
        message: `已拒绝非局域网连接：${remoteAddress || '未知地址'}`
      });
      return;
    }

    if (hostOptions.allowedIps.length && !hostOptions.allowedIps.includes(remoteAddress)) {
      socket.send(JSON.stringify({ type: 'network_rejected' }));
      socket.close();
      sendToRenderer('host:status', {
        state: 'rejected',
        message: `已拒绝未在白名单内的设备：${remoteAddress || '未知地址'}`
      });
      return;
    }

    socket.isAuthed = false;
    socket.authAttempts = 0;
    socket.authSalt = randomToken(16);
    socket.authChallenge = randomToken(24);
    socket.authTimer = setTimeout(() => socket.close(), AUTH_TIMEOUT_MS);

    socket.send(JSON.stringify({
      type: 'auth_challenge',
      version: PROTOCOL_VERSION,
      salt: socket.authSalt,
      challenge: socket.authChallenge
    }));

    socket.on('message', async (data, isBinary) => {
      if (isBinary) {
        return;
      }

      const message = safeJson(data);
      if (!message) {
        return;
      }

      if (message.type === 'auth') {
        socket.authAttempts += 1;
        const secret = deriveSecret(hostOptions.password, socket.authSalt);
        const expectedProof = hmacHex(secret, socket.authChallenge);

        if (timingSafeEqualHex(message.proof, expectedProof)) {
          clearTimeout(socket.authTimer);
          const channel = message.channel === 'file' ? 'file' : 'control';
          if (channel === 'file') {
            if (hostFileSockets.size >= 1) {
              socket.send(JSON.stringify({ type: 'busy' }));
              socket.close();
              return;
            }

            socket.sessionKey = deriveSessionKey(secret, socket.authChallenge);
            socket.isAuthed = true;
            socket.channel = 'file';
            hostFileSockets.add(socket);
            socket.send(JSON.stringify({ type: 'auth_ok', channel: 'file' }));
            sendFileStatus('host', '文件通道已连接，可稳定传输文件', 'success');
            return;
          }

          if (connectedSockets.size >= 1) {
            socket.send(JSON.stringify({ type: 'busy' }));
            socket.close();
            return;
          }

          if (hostOptions.requireApproval) {
            socket.send(JSON.stringify({ type: 'auth_pending' }));
            sendToRenderer('host:status', {
              state: 'pending-approval',
              message: `等待你确认连接请求：${remoteAddress}`
            });
          }

          const allowed = !hostOptions.requireApproval || await confirmRemoteConnection(remoteAddress);
          if (!allowed) {
            socket.send(JSON.stringify({ type: 'auth_denied' }));
            socket.close();
            return;
          }

          socket.sessionKey = deriveSessionKey(secret, socket.authChallenge);
          socket.isAuthed = true;
          socket.channel = 'control';
          connectedSockets.add(socket);
          socket.send(JSON.stringify({ type: 'auth_ok', channel: 'control' }));
          sendToRenderer('host:status', {
            state: 'client-connected',
            message: `控制端已连接：${remoteAddress}`
          });
          createControlOverlayWindow();
          sendToRenderer('host:signal', { kind: 'client-connected' });
          return;
        }

        if (socket.authAttempts >= MAX_AUTH_ATTEMPTS) {
          socket.send(JSON.stringify({ type: 'auth_failed' }));
          socket.close();
          return;
        }

        socket.send(JSON.stringify({ type: 'auth_failed' }));
        return;
      }

      if (!socket.isAuthed) {
        return;
      }

      const secureMessage = decryptPayload(socket.sessionKey, message);
      if (!secureMessage) {
        socket.close();
        return;
      }

      if (secureMessage.type === 'mouse') {
        await handleMouseEvent(secureMessage.payload);
      } else if (secureMessage.type === 'keyboard') {
        await handleKeyboardEvent(secureMessage.payload);
      } else if (secureMessage.type === 'shortcut') {
        await handleShortcut(secureMessage.payload);
      } else if (secureMessage.type === 'signal') {
        sendToRenderer('host:signal', secureMessage.payload);
      } else if (secureMessage.type === 'clipboard') {
        applyRemoteClipboard(secureMessage.clipboard || secureMessage.text);
      } else if (secureMessage.type === 'file-transfer') {
        await receiveFile('host', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-start') {
        receiveFileStart('host', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-chunk') {
        receiveFileChunk('host', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-end') {
        await receiveFileEnd('host', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-cancel') {
        receiveFileCancel('host', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-status') {
        handleTransferStatus('host', secureMessage.file);
      }
    });

    socket.on('close', () => {
      clearTimeout(socket.authTimer);
      const wasAuthed = socket.isAuthed;
      if (socket.channel === 'file') {
        hostFileSockets.delete(socket);
        clearIncomingTransfers('host');
        if (wasAuthed) {
          sendFileStatus('host', '文件通道已断开，控制仍可继续', 'error');
        }
        return;
      }

      connectedSockets.delete(socket);
      clearIncomingTransfers('host');
      if (wasAuthed) {
        for (const fileSocket of hostFileSockets) {
          fileSocket.closeReason = '控制通道已断开';
          fileSocket.close();
        }
        hostFileSockets.clear();
        sendToRenderer('host:status', {
          state: 'client-disconnected',
          message: '控制端已断开'
        });
        closeControlOverlayWindow();
        sendFileStatus('host', '控制端已断开，文件传输不可用', 'error');
        sendToRenderer('host:signal', { kind: 'client-disconnected' });
        stopClipboardLoopIfIdle();
      }
    });
  });

  return new Promise((resolve, reject) => {
    hostServer.once('listening', () => {
      resolve({
        port,
        addresses: getLanAddresses()
      });
    });

    hostServer.once('error', (error) => {
      hostServer = null;
      const message = error.code === 'EADDRINUSE'
        ? `端口 ${port} 已被其他程序占用。请关闭旧版远程桌面，或换一个端口。`
        : `服务启动失败：${error.message}`;

      sendToRenderer('host:status', {
        state: 'error',
        message
      });
      reject(new Error(message));
    });
  });
}

function disconnectClient() {
  const reason = clientSocket && clientSocket.closeReason ? clientSocket.closeReason : '已断开连接';
  if (clientFileSocket) {
    clientFileSocket.closeReason = reason;
    clientFileSocket.close();
    clientFileSocket = null;
  }
  if (clientSocket) {
    clientSocket.closeReason = reason;
    clientSocket.close();
    clientSocket = null;
  }
  clientOptions = null;
  stopClipboardLoopIfIdle();

  sendToRenderer('client:status', {
    state: 'disconnected',
    message: reason
  });
}

function connectClient(options) {
  disconnectClient();

  const host = String(options.host || '').trim();
  const port = Number(options.port) || DEFAULT_PORT;
  const password = String(options.password || '').trim();
  clientOptions = {
    syncClipboard: options.syncClipboard !== false
  };
  startClipboardLoop();

  if (!host || !password) {
    throw new Error('必须输入 IP 地址和密码');
  }

  if (!isPrivateIpAddress(host)) {
    throw new Error('为避免信息泄露，当前版本只允许连接局域网、本机或 Tailscale/ZeroTier 这类私有地址');
  }

  clientSocket = new WebSocket(`ws://${host}:${port}`, {
    perMessageDeflate: false,
    maxPayload: WEBSOCKET_MAX_PAYLOAD_BYTES
  });
  clientSocket.closeReason = '';
  const socket = clientSocket;

  socket.on('open', () => {
    enableTcpLowLatency(socket);
    attachWebSocketHeartbeat(socket, 'client');
    sendToRenderer('client:status', {
      state: 'authenticating',
      message: '正在验证密码'
    });
  });

  socket.on('message', (data, isBinary) => {
    if (isBinary) {
      return;
    }

    const message = safeJson(data);
    if (!message) {
      return;
    }

    if (message.type === 'auth_challenge') {
      if (message.version !== PROTOCOL_VERSION) {
        socket.closeReason = '两端程序版本不一致，请两边都使用最新打包版本';
        disconnectClient();
        return;
      }

      const secret = deriveSecret(password, message.salt);
      socket.sessionKey = deriveSessionKey(secret, message.challenge);
      socket.send(JSON.stringify({
        type: 'auth',
        proof: hmacHex(secret, message.challenge)
      }));
    } else if (message.type === 'auth_pending') {
      sendToRenderer('client:status', {
        state: 'pending',
        message: '等待被控端确认连接'
      });
    } else if (message.type === 'auth_ok') {
      sendToRenderer('client:status', {
        state: 'connected',
        message: '连接成功'
      });
      connectClientFileChannel({ host, port, password });
    } else if (message.type === 'auth_failed') {
      socket.closeReason = '密码错误，或两端程序版本不一致';
      sendToRenderer('client:status', {
        state: 'error',
        message: socket.closeReason
      });
    } else if (message.type === 'auth_denied') {
      socket.closeReason = '被控端拒绝了连接';
      sendToRenderer('client:status', {
        state: 'error',
        message: socket.closeReason
      });
    } else if (message.type === 'busy') {
      socket.closeReason = '被控端已有连接';
      sendToRenderer('client:status', {
        state: 'error',
        message: socket.closeReason
      });
    } else if (message.type === 'network_rejected') {
      socket.closeReason = '被控端拒绝了非局域网连接';
      sendToRenderer('client:status', {
        state: 'error',
        message: socket.closeReason
      });
    } else if (message.type === 'secure') {
      const secureMessage = decryptPayload(socket.sessionKey, message);
      if (!secureMessage) {
        socket.closeReason = '加密消息校验失败，连接已断开';
        disconnectClient();
        return;
      }

      if (secureMessage.type === 'frame') {
        sendToRenderer('client:frame', secureMessage);
      } else if (secureMessage.type === 'signal') {
        sendToRenderer('client:signal', secureMessage.payload);
      } else if (secureMessage.type === 'clipboard') {
        applyRemoteClipboard(secureMessage.clipboard || secureMessage.text);
      } else if (secureMessage.type === 'file-transfer') {
        receiveFile('client', secureMessage.file, socket).catch((error) => {
          sendFileStatus('client', `保存文件失败：${error.message}`, 'error');
        });
      } else if (secureMessage.type === 'file-transfer-start') {
        receiveFileStart('client', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-chunk') {
        receiveFileChunk('client', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-end') {
        receiveFileEnd('client', secureMessage.file, socket).catch((error) => {
          sendFileStatus('client', `保存文件失败：${error.message}`, 'error');
        });
      } else if (secureMessage.type === 'file-transfer-cancel') {
        receiveFileCancel('client', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-status') {
        handleTransferStatus('client', secureMessage.file);
      }
    }
  });

  socket.on('error', (error) => {
    socket.closeReason = `连接失败：${error.message}`;
    clearIncomingTransfers('client');
    sendToRenderer('client:status', {
      state: 'error',
      message: socket.closeReason
    });
  });

  socket.on('close', () => {
    if (clientFileSocket) {
      clientFileSocket.closeReason = '控制通道已断开';
      clientFileSocket.close();
      clientFileSocket = null;
    }
    clearIncomingTransfers('client');
    sendToRenderer('client:status', {
      state: 'disconnected',
      message: socket.closeReason || '连接已关闭'
    });
    sendFileStatus('client', '被控端已断开，文件传输不可用', 'error');
    stopClipboardLoopIfIdle();
  });
}

function connectClientFileChannel(options) {
  if (clientFileSocket) {
    clientFileSocket.close();
    clientFileSocket = null;
  }

  const host = String(options.host || '').trim();
  const port = Number(options.port) || DEFAULT_PORT;
  const password = String(options.password || '').trim();
  clientFileSocket = new WebSocket(`ws://${host}:${port}`, {
    perMessageDeflate: false,
    maxPayload: WEBSOCKET_MAX_PAYLOAD_BYTES
  });
  clientFileSocket.closeReason = '';
  const socket = clientFileSocket;

  socket.on('open', () => {
    enableTcpLowLatency(socket);
    attachWebSocketHeartbeat(socket, 'client');
  });

  socket.on('message', (data, isBinary) => {
    if (isBinary) {
      return;
    }

    const message = safeJson(data);
    if (!message) {
      return;
    }

    if (message.type === 'auth_challenge') {
      if (message.version !== PROTOCOL_VERSION) {
        socket.closeReason = '文件通道版本不一致';
        socket.close();
        return;
      }

      const secret = deriveSecret(password, message.salt);
      socket.sessionKey = deriveSessionKey(secret, message.challenge);
      socket.send(JSON.stringify({
        type: 'auth',
        channel: 'file',
        proof: hmacHex(secret, message.challenge)
      }));
    } else if (message.type === 'auth_ok') {
      sendFileStatus('client', '文件通道已连接，可稳定传输文件', 'success');
    } else if (message.type === 'busy') {
      sendFileStatus('client', '被控端文件通道正忙，稍后再试', 'error');
      socket.close();
    } else if (message.type === 'auth_failed' || message.type === 'auth_denied' || message.type === 'network_rejected') {
      sendFileStatus('client', '文件通道认证失败，请重新连接', 'error');
      socket.close();
    } else if (message.type === 'secure') {
      const secureMessage = decryptPayload(socket.sessionKey, message);
      if (!secureMessage) {
        socket.closeReason = '文件通道加密校验失败';
        socket.close();
        return;
      }

      if (secureMessage.type === 'file-transfer') {
        receiveFile('client', secureMessage.file, socket).catch((error) => {
          sendFileStatus('client', `保存文件失败：${error.message}`, 'error');
        });
      } else if (secureMessage.type === 'file-transfer-start') {
        receiveFileStart('client', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-chunk') {
        receiveFileChunk('client', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-end') {
        receiveFileEnd('client', secureMessage.file, socket).catch((error) => {
          sendFileStatus('client', `保存文件失败：${error.message}`, 'error');
        });
      } else if (secureMessage.type === 'file-transfer-cancel') {
        receiveFileCancel('client', secureMessage.file, socket);
      } else if (secureMessage.type === 'file-transfer-status') {
        handleTransferStatus('client', secureMessage.file);
      }
    }
  });

  socket.on('error', (error) => {
    socket.closeReason = `文件通道连接失败：${error.message}`;
    sendFileStatus('client', socket.closeReason, 'error');
  });

  socket.on('close', () => {
    if (clientFileSocket === socket) {
      clientFileSocket = null;
    }
    clearIncomingTransfers('client');
    sendFileStatus('client', socket.closeReason || '文件通道已断开，控制仍可继续', 'error');
  });
}

ipcMain.handle('host:start', (_event, options) => startHost(options));
ipcMain.handle('host:stop', () => stopHost());
ipcMain.handle('client:connect', (_event, options) => connectClient(options));
ipcMain.handle('client:disconnect', () => disconnectClient());
ipcMain.handle('host:preferences-load', () => loadHostPreferences());
ipcMain.handle('host:preferences-save', (_event, preferences) => saveHostPreferences(preferences || {}));
ipcMain.handle('client:diagnose', (_event, options) => diagnoseConnection(options));
ipcMain.handle('lan:scan', (_event, options) => requestLanScan(options || {}));
ipcMain.handle('host:kick-client', () => {
  for (const socket of connectedSockets) {
    socket.close();
  }
  connectedSockets.clear();
  sendToRenderer('host:status', {
    state: 'client-disconnected',
    message: '已踢出当前控制端'
  });
  sendToRenderer('host:signal', { kind: 'client-disconnected' });
  return true;
});
ipcMain.handle('file:send', (_event, side) => sendFileFromSide(side));
ipcMain.handle('file:send-path', (_event, side, filePath) => {
  const safePath = String(filePath || '');
  if (!safePath) {
    throw new Error('拖拽的文件路径无效');
  }
  return sendFileFromPath(side, safePath);
});
ipcMain.handle('file:cancel', (_event, side) => cancelFileTransfer(side));
async function listCaptureSources() {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 0, height: 0 }
  });
  return sources.map((source, index) => ({
    id: source.id,
    name: source.name || `屏幕 ${index + 1}`,
    displayId: source.display_id || '',
    index
  }));
}

function displayForCaptureSource(source) {
  const displays = screen.getAllDisplays();
  if (source && source.display_id) {
    const display = displays.find((candidate) => String(candidate.id) === String(source.display_id));
    if (display) {
      return display;
    }
  }

  return screen.getPrimaryDisplay();
}

ipcMain.handle('host:capture-sources', () => listCaptureSources());
ipcMain.handle('host:capture-settings', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 0, height: 0 }
  });
  const selectedSource = sources.find((source) => hostOptions && source.id === hostOptions.displayId) || sources[0];
  const display = displayForCaptureSource(selectedSource);
  const screenSize = getScreenControlSize(display);
  const captureSize = hostOptions ? getCaptureSize(screenSize.width, screenSize.height) : screenSize;
  if (hostOptions) {
    hostOptions.captureBounds = {
      x: display.bounds.x,
      y: display.bounds.y
    };
  }

  return {
    fps: hostOptions && hostOptions.lowLatency ? Math.min(hostOptions.fps, 60) : hostOptions ? hostOptions.fps : DEFAULT_FPS,
    width: captureSize.width,
    height: captureSize.height,
    screenWidth: screenSize.width,
    screenHeight: screenSize.height,
    screenX: display.bounds.x,
    screenY: display.bounds.y,
    lowLatency: hostOptions ? hostOptions.lowLatency : false
  };
});

ipcMain.on('host:signal', (_event, signal) => {
  for (const socket of connectedSockets) {
    if (socket.readyState === WebSocket.OPEN && socket.isAuthed) {
      sendSecure(socket, { type: 'signal', payload: signal });
    }
  }
});

ipcMain.on('client:signal', (_event, signal) => {
  if (clientSocket && clientSocket.readyState === WebSocket.OPEN && clientSocket.sessionKey) {
    sendSecure(clientSocket, { type: 'signal', payload: signal });
  }
});

ipcMain.on('client:mouse', (_event, payload) => {
  if (clientSocket && clientSocket.readyState === WebSocket.OPEN && clientSocket.sessionKey) {
    sendSecure(clientSocket, { type: 'mouse', payload });
  }
});

ipcMain.on('client:keyboard', (_event, payload) => {
  if (clientSocket && clientSocket.readyState === WebSocket.OPEN && clientSocket.sessionKey) {
    sendSecure(clientSocket, { type: 'keyboard', payload });
  }
});

ipcMain.on('client:shortcut', (_event, payload) => {
  if (clientSocket && clientSocket.readyState === WebSocket.OPEN && clientSocket.sessionKey) {
    sendSecure(clientSocket, { type: 'shortcut', payload });
  }
});

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, Math.round(number)));
}

app.whenReady().then(() => {
  createWindow();
  startDiscovery();
});

app.on('window-all-closed', () => {
  stopHost();
  disconnectClient();
  stopHostDiscovery();
  if (discoverySocket) {
    discoverySocket.close();
    discoverySocket = null;
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
