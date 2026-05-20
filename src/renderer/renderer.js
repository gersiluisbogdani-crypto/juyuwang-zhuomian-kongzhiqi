const showHost = document.getElementById('showHost');
const showClient = document.getElementById('showClient');
const browserWarning = document.getElementById('browserWarning');
const hostPanel = document.getElementById('hostPanel');
const clientPanel = document.getElementById('clientPanel');
const hostForm = document.getElementById('hostForm');
const stopHost = document.getElementById('stopHost');
const hostStatus = document.getElementById('hostStatus');
const hostAddresses = document.getElementById('hostAddresses');
const hostFileStatus = document.getElementById('hostFileStatus');
const hostSendFile = document.getElementById('hostSendFile');
const hostCancelFile = document.getElementById('hostCancelFile');
const hostPassword = document.getElementById('hostPassword');
const toggleHostPassword = document.getElementById('toggleHostPassword');
const regenerateHostPassword = document.getElementById('regenerateHostPassword');
const allowedIps = document.getElementById('allowedIps');
const fixedPassword = document.getElementById('fixedPassword');
const saveHostPrefs = document.getElementById('saveHostPrefs');
const kickClient = document.getElementById('kickClient');
const qualityPreset = document.getElementById('qualityPreset');
const hostDisplay = document.getElementById('hostDisplay');
const clientForm = document.getElementById('clientForm');
const connectionHistory = document.getElementById('connectionHistory');
const lanHosts = document.getElementById('lanHosts');
const disconnectClient = document.getElementById('disconnectClient');
const clientStatus = document.getElementById('clientStatus');
const clientFileStatus = document.getElementById('clientFileStatus');
const clientSendFile = document.getElementById('clientSendFile');
const clientCancelFile = document.getElementById('clientCancelFile');
const connectionStats = document.getElementById('connectionStats');
const viewerMode = document.getElementById('viewerMode');
const captureKeyboard = document.getElementById('captureKeyboard');
const hideLocalCursor = document.getElementById('hideLocalCursor');
const autoReconnect = document.getElementById('autoReconnect');
const scanLan = document.getElementById('scanLan');
const diagnoseClient = document.getElementById('diagnoseClient');
const sendAltTab = document.getElementById('sendAltTab');
const sendCtrlAltDel = document.getElementById('sendCtrlAltDel');
const sendWin = document.getElementById('sendWin');
const sendCopy = document.getElementById('sendCopy');
const sendPaste = document.getElementById('sendPaste');
const sendScreenshot = document.getElementById('sendScreenshot');
const sendLock = document.getElementById('sendLock');
const sendTaskManager = document.getElementById('sendTaskManager');
const toggleFullscreen = document.getElementById('toggleFullscreen');
const restartVideo = document.getElementById('restartVideo');
const viewer = document.getElementById('viewer');
const viewerWrap = viewer.parentElement;
const remoteCursor = document.getElementById('remoteCursor');

let remoteWidth = 1;
let remoteHeight = 1;
let isPointerDown = false;
let pendingMouseMove = null;
let mouseMoveTimer = 0;
let lastMouseMoveSentAt = 0;
let hostPeer = null;
let clientPeer = null;
let hostStream = null;
let statsTimer = null;
let previousInboundStats = null;
let allowReconnect = false;
let isConnecting = false;
let reconnectTimer = null;
let reconnectAttempt = 0;
let lastClientConnectOptions = null;
let videoRestartTimer = null;
let lastVideoRestartAt = 0;
let lastFeedbackAt = 0;
let lastQualityLevel = 'unknown';
let hostAdaptiveLevel = 'good';
let stalledVideoSamples = 0;
let suppressVideoRestart = false;
let hostControlConnected = false;
let clientControlConnected = false;
const activeFileTransfers = {
  host: null,
  client: null
};
const hasNativeBridge = Boolean(window.remoteDesktop);
const peerConfig = { iceServers: [] };
const qualityPresets = {
  fast: { fps: 60, resolution: 'hd2k', lowLatency: true },
  weak: { fps: 60, resolution: 'hd2k', lowLatency: true },
  balanced: { fps: 75, resolution: 'hd2k', lowLatency: false },
  clear: { fps: 60, resolution: 'hd2k', lowLatency: false },
  quality2k: { fps: 90, resolution: 'hd2k', lowLatency: false }
};
const qualityVideoProfile = {
  maxBitrate: 55_000_000,
  minBitrateKbps: 6_000,
  startBitrateKbps: 30_000,
  maxBitrateKbps: 55_000,
  degradationPreference: 'balanced',
  codecOrder: ['H264', 'VP9', 'VP8']
};
const lowLatencyVideoProfile = {
  maxBitrate: 36_000_000,
  minBitrateKbps: 3_000,
  startBitrateKbps: 18_000,
  maxBitrateKbps: 36_000,
  degradationPreference: 'maintain-framerate',
  codecOrder: ['H264', 'VP8', 'VP9']
};

function serializeDescription(description) {
  if (!description || !description.type || !description.sdp) {
    throw new Error('WebRTC 会话描述为空');
  }

  return {
    type: description.type,
    sdp: description.sdp
  };
}

function serializeCandidate(candidate) {
  if (!candidate) {
    return null;
  }

  if (typeof candidate.toJSON === 'function') {
    return candidate.toJSON();
  }

  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
    usernameFragment: candidate.usernameFragment
  };
}

function videoProfile(settings) {
  return settings && settings.lowLatency ? lowLatencyVideoProfile : qualityVideoProfile;
}

function preferVideoCodec(sdp, codecNames, profile) {
  const lines = sdp.split('\r\n');
  const mediaLineIndex = lines.findIndex((line) => line.startsWith('m=video '));
  if (mediaLineIndex === -1) {
    return sdp;
  }

  const payloadByCodec = new Map();
  for (const line of lines) {
    const match = line.match(/^a=rtpmap:(\d+)\s+([^/]+)/i);
    if (match) {
      const payloadType = match[1];
      const codec = match[2].toUpperCase();
      const payloads = payloadByCodec.get(codec) || [];
      payloads.push(payloadType);
      payloadByCodec.set(codec, payloads);
    }
  }

  const mediaParts = lines[mediaLineIndex].split(' ');
  const header = mediaParts.slice(0, 3);
  const payloads = mediaParts.slice(3);
  const preferredPayloads = codecNames
    .flatMap((codec) => payloadByCodec.get(codec.toUpperCase()) || [])
    .filter((payload) => payloads.includes(payload));

  if (!preferredPayloads.length) {
    return sdp;
  }

  const remainingPayloads = payloads.filter((payload) => !preferredPayloads.includes(payload));
  lines[mediaLineIndex] = [...header, ...preferredPayloads, ...remainingPayloads].join(' ');

  return lines.map((line) => {
    if (!/^a=fmtp:\d+ /.test(line)) {
      return line;
    }

    if (line.includes('x-google-start-bitrate')) {
      return line;
    }

    return `${line};x-google-min-bitrate=${profile.minBitrateKbps};x-google-start-bitrate=${profile.startBitrateKbps};x-google-max-bitrate=${profile.maxBitrateKbps}`;
  }).join('\r\n');
}

function generatePassword() {
  const bytes = new Uint8Array(12);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(36).padStart(2, '0')).join('').slice(0, 18);
}

function setMode(mode) {
  const hostActive = mode === 'host';
  showHost.classList.toggle('active', hostActive);
  showClient.classList.toggle('active', !hostActive);
  hostPanel.classList.toggle('active', hostActive);
  clientPanel.classList.toggle('active', !hostActive);
}

async function refreshCaptureSources() {
  if (!hasNativeBridge) {
    return;
  }

  try {
    const sources = await window.remoteDesktop.listCaptureSources();
    const currentValue = hostDisplay.value;
    hostDisplay.innerHTML = '';
    for (const source of sources) {
      const option = document.createElement('option');
      option.value = source.id;
      option.textContent = source.index === 0 ? `${source.name}（主屏幕）` : source.name;
      hostDisplay.appendChild(option);
    }

    if (sources.some((source) => source.id === currentValue)) {
      hostDisplay.value = currentValue;
    }
  } catch (error) {
    hostStatus.textContent = `读取屏幕失败：${error.message}`;
  }
}

function setQualityPreset(name) {
  const preset = qualityPresets[name];
  if (!preset) {
    return;
  }

  document.getElementById('hostFps').value = String(preset.fps);
  document.getElementById('hostResolution').value = preset.resolution;
  document.getElementById('lowLatencyMode').checked = preset.lowLatency;
}

function qualityLabel(feedback) {
  if (feedback.rttMs >= 180 || feedback.jitterMs >= 45 || feedback.fps < 25 || feedback.lostDelta >= 20) {
    return { level: 'bad', text: '不稳定' };
  }
  if (feedback.rttMs >= 100 || feedback.jitterMs >= 28 || feedback.fps < 45 || feedback.lostDelta >= 8) {
    return { level: 'poor', text: '一般' };
  }
  if (feedback.rttMs >= 55 || feedback.jitterMs >= 16 || feedback.fps < 58 || feedback.lostDelta >= 3) {
    return { level: 'fair', text: '良好' };
  }
  return { level: 'good', text: '优秀' };
}

function updateLanHosts(hosts) {
  const currentValue = lanHosts.value;
  lanHosts.innerHTML = '';

  if (!hosts || !hosts.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '未发现设备';
    lanHosts.appendChild(option);
    return;
  }

  for (const host of hosts) {
    const option = document.createElement('option');
    option.value = `${host.address}:${host.port}`;
    option.textContent = `${host.name} · ${host.address}:${host.port}`;
    lanHosts.appendChild(option);
  }

  if (Array.from(lanHosts.options).some((option) => option.value === currentValue)) {
    lanHosts.value = currentValue;
  }
}

function applySelectedLanHost() {
  if (!lanHosts.value) {
    return;
  }

  const [host, port] = lanHosts.value.split(':');
  document.getElementById('clientHost').value = host || '';
  document.getElementById('clientPort').value = port || '7788';
}

function updateFileButtons() {
  const hostTransferring = Boolean(activeFileTransfers.host);
  const clientTransferring = Boolean(activeFileTransfers.client);
  hostSendFile.disabled = !hostControlConnected || hostTransferring;
  clientSendFile.disabled = !clientControlConnected || clientTransferring;
  hostSendFile.hidden = hostTransferring;
  clientSendFile.hidden = clientTransferring;
  hostCancelFile.hidden = !hostTransferring;
  clientCancelFile.hidden = !clientTransferring;
}

function loadConnectionHistory() {
  try {
    return JSON.parse(window.localStorage.getItem('connectionHistory') || '[]');
  } catch {
    return [];
  }
}

function saveConnectionHistoryEntry(entry) {
  if (!entry.host || !entry.port) {
    return;
  }

  const history = loadConnectionHistory()
    .filter((item) => item.host !== entry.host || String(item.port) !== String(entry.port));
  history.unshift({
    host: entry.host,
    port: String(entry.port),
    name: entry.name || entry.host,
    lastConnectedAt: Date.now()
  });
  window.localStorage.setItem('connectionHistory', JSON.stringify(history.slice(0, 12)));
  renderConnectionHistory();
}

function renderConnectionHistory() {
  const history = loadConnectionHistory();
  const currentValue = connectionHistory.value;
  connectionHistory.innerHTML = '';
  const emptyOption = document.createElement('option');
  emptyOption.value = '';
  emptyOption.textContent = history.length ? '选择历史设备' : '暂无历史';
  connectionHistory.appendChild(emptyOption);

  for (const item of history) {
    const option = document.createElement('option');
    option.value = `${item.host}:${item.port}`;
    option.textContent = `${item.name || item.host} · ${item.host}:${item.port}`;
    connectionHistory.appendChild(option);
  }

  if (Array.from(connectionHistory.options).some((option) => option.value === currentValue)) {
    connectionHistory.value = currentValue;
  }
}

function applySelectedHistory() {
  if (!connectionHistory.value) {
    return;
  }

  const [host, port] = connectionHistory.value.split(':');
  document.getElementById('clientHost').value = host || '';
  document.getElementById('clientPort').value = port || '7788';
}

function markCustomPreset() {
  qualityPreset.value = 'custom';
}

async function loadHostPreferences() {
  if (!hasNativeBridge) {
    return;
  }

  const preferences = await window.remoteDesktop.loadHostPreferences();
  fixedPassword.checked = preferences.fixedPassword;
  allowedIps.value = preferences.allowedIps || '';
  document.getElementById('hostPort').value = String(preferences.port || 7788);
  if (preferences.fixedPassword && preferences.password) {
    hostPassword.value = preferences.password;
  }
}

async function saveCurrentHostPreferences() {
  if (!hasNativeBridge) {
    return;
  }

  const preferences = await window.remoteDesktop.saveHostPreferences({
    fixedPassword: fixedPassword.checked,
    password: hostPassword.value,
    allowedIps: allowedIps.value,
    port: document.getElementById('hostPort').value
  });
  fixedPassword.checked = preferences.fixedPassword;
  allowedIps.value = preferences.allowedIps || '';
  hostStatus.textContent = '设置已保存';
}

function scheduleReconnect() {
  if (!allowReconnect || isConnecting || !autoReconnect.checked || !lastClientConnectOptions || reconnectTimer) {
    return;
  }

  reconnectAttempt += 1;
  const delay = Math.min(10_000, 1500 + reconnectAttempt * 1000);
  clientStatus.textContent = `连接已断开，${Math.round(delay / 1000)} 秒后自动重连`;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      clientStatus.textContent = '正在自动重连...';
      isConnecting = true;
      await window.remoteDesktop.connect(lastClientConnectOptions);
    } catch (error) {
      clientStatus.textContent = `自动重连失败：${error.message}`;
      scheduleReconnect();
    } finally {
      isConnecting = false;
    }
  }, delay);
}

function cancelReconnect() {
  allowReconnect = false;
  isConnecting = false;
  reconnectAttempt = 0;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

async function sendFile(side) {
  if (!hasNativeBridge) {
    const status = side === 'host' ? hostFileStatus : clientFileStatus;
    status.textContent = '请打开打包后的 App 使用文件传输';
    return;
  }

  const status = side === 'host' ? hostFileStatus : clientFileStatus;
  status.textContent = '正在选择文件...';
  try {
    await window.remoteDesktop.sendFile(side);
  } catch (error) {
    status.textContent = `发送失败：${error.message}`;
  }
}

async function sendDroppedFile(side, filePath) {
  const status = side === 'host' ? hostFileStatus : clientFileStatus;
  if (!hasNativeBridge) {
    status.textContent = '请打开打包后的 App 使用拖拽发送';
    return;
  }
  if (!filePath) {
    status.textContent = '拖拽的文件路径无效';
    return;
  }

  status.textContent = '正在发送拖拽文件...';
  try {
    await window.remoteDesktop.sendDroppedFile(side, filePath);
  } catch (error) {
    status.textContent = `发送失败：${error.message}`;
  }
}

async function cancelFileTransfer(side) {
  if (!hasNativeBridge) {
    return;
  }

  const status = side === 'host' ? hostFileStatus : clientFileStatus;
  status.textContent = '正在取消传输...';
  await window.remoteDesktop.cancelFileTransfer(side);
}

function setFileTransferState(status) {
  const side = status.side === 'host' ? 'host' : 'client';
  const transfer = status.transfer || null;
  const activeStates = ['sending', 'receiving', 'canceling'];
  activeFileTransfers[side] = transfer && activeStates.includes(status.state) ? transfer : null;
  updateFileButtons();
}

function installDropToSend(target, side) {
  target.addEventListener('dragover', (event) => {
    if (!hasNativeBridge || side === 'host' && !hostControlConnected || side === 'client' && !clientControlConnected) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    target.classList.add('drag-over');
  });
  target.addEventListener('dragleave', () => {
    target.classList.remove('drag-over');
  });
  target.addEventListener('drop', (event) => {
    target.classList.remove('drag-over');
    if (!hasNativeBridge || side === 'host' && !hostControlConnected || side === 'client' && !clientControlConnected) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    const filePath = file && window.remoteDesktop.getDroppedFilePath(file);
    sendDroppedFile(side, filePath).catch(() => {});
  });
}

function getVideoBounds(containerWidth, containerHeight, contentWidth, contentHeight) {
  const mode = document.fullscreenElement === viewerWrap ? 'contain' : viewerMode.value;
  const scale = mode === 'cover'
    ? Math.max(containerWidth / contentWidth, containerHeight / contentHeight)
    : Math.min(containerWidth / contentWidth, containerHeight / contentHeight);
  const width = contentWidth * scale;
  const height = contentHeight * scale;
  return {
    x: (containerWidth - width) / 2,
    y: (containerHeight - height) / 2,
    width,
    height
  };
}

function viewerPoint(event) {
  const rect = viewer.getBoundingClientRect();
  const videoWidth = viewer.videoWidth || remoteWidth;
  const videoHeight = viewer.videoHeight || remoteHeight;
  const bounds = getVideoBounds(rect.width, rect.height, videoWidth, videoHeight);
  const xInViewer = event.clientX - rect.left;
  const yInViewer = event.clientY - rect.top;
  const scaleX = remoteWidth / bounds.width;
  const scaleY = remoteHeight / bounds.height;

  return {
    x: Math.max(0, Math.min(remoteWidth, (xInViewer - bounds.x) * scaleX)),
    y: Math.max(0, Math.min(remoteHeight, (yInViewer - bounds.y) * scaleY))
  };
}

function viewerScreenPoint(point) {
  const rect = viewer.getBoundingClientRect();
  const videoWidth = viewer.videoWidth || remoteWidth;
  const videoHeight = viewer.videoHeight || remoteHeight;
  const bounds = getVideoBounds(rect.width, rect.height, videoWidth, videoHeight);
  return {
    x: rect.left + bounds.x + point.x / remoteWidth * bounds.width,
    y: rect.top + bounds.y + point.y / remoteHeight * bounds.height
  };
}

function updateRemoteCursor(point) {
  const screenPoint = viewerScreenPoint(point);
  const wrapRect = viewerWrap.getBoundingClientRect();
  remoteCursor.style.left = `${screenPoint.x - wrapRect.left}px`;
  remoteCursor.style.top = `${screenPoint.y - wrapRect.top}px`;
  remoteCursor.hidden = false;
}

function sendRemoteMouseMove(point) {
  pendingMouseMove = point;
  updateRemoteCursor(point);

  if (mouseMoveTimer) {
    return;
  }

  const delay = Math.max(0, 8 - (performance.now() - lastMouseMoveSentAt));
  mouseMoveTimer = window.setTimeout(() => {
    mouseMoveTimer = 0;
    if (!pendingMouseMove) {
      return;
    }

    const pointToSend = pendingMouseMove;
    pendingMouseMove = null;
    lastMouseMoveSentAt = performance.now();
    window.remoteDesktop.sendMouse({
      event: 'move',
      ...pointToSend
    });
  }, delay);
}

function clearViewer() {
  viewer.pause();
  viewer.removeAttribute('src');
  viewer.srcObject = null;
  viewer.load();
}

function applyViewerMode() {
  const mode = viewerMode.value;
  viewerWrap.classList.toggle('ratio-16-9', mode === 'ratio16x9');
  viewer.classList.toggle('video-cover', mode === 'cover');
}

function applyCursorMode() {
  viewerWrap.classList.toggle('hide-local-cursor', hideLocalCursor.checked);
}

function shouldCaptureKeyboard(event) {
  if (!hasNativeBridge || !captureKeyboard.checked || !clientPanel.classList.contains('active')) {
    return false;
  }

  const tagName = event.target && event.target.tagName;
  return !['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(tagName);
}

function sendKeyboardEvent(event, type) {
  if (!shouldCaptureKeyboard(event)) {
    return;
  }

  event.preventDefault();
  window.remoteDesktop.sendKeyboard({
    event: type,
    key: event.key,
    code: event.code
  });
}

function sendShortcut(shortcut) {
  if (!hasNativeBridge) {
    return;
  }

  window.remoteDesktop.sendShortcut({ shortcut });
}

async function toggleViewerFullscreen() {
  if (document.fullscreenElement) {
    await document.exitFullscreen();
    return;
  }

  await viewerWrap.requestFullscreen();
  viewer.focus();
}

function stopHostStream() {
  if (hostPeer) {
    hostPeer.close();
    hostPeer = null;
  }

  if (hostStream) {
    for (const track of hostStream.getTracks()) {
      track.stop();
    }
    hostStream = null;
  }
}

function stopClientStream() {
  if (videoRestartTimer) {
    clearTimeout(videoRestartTimer);
    videoRestartTimer = null;
  }
  if (clientPeer) {
    suppressVideoRestart = true;
    clientPeer.close();
    clientPeer = null;
    setTimeout(() => {
      suppressVideoRestart = false;
    }, 500);
  }
  stopStatsMonitor();
  clearViewer();
}

function startStatsMonitor() {
  stopStatsMonitor();
  previousInboundStats = null;
  stalledVideoSamples = 0;
  statsTimer = setInterval(updateConnectionStats, 1000);
}

function stopStatsMonitor() {
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
  previousInboundStats = null;
  stalledVideoSamples = 0;
  connectionStats.textContent = '等待视频流';
}

function scheduleVideoRestart(reason) {
  if (!hasNativeBridge || suppressVideoRestart || videoRestartTimer || !lastClientConnectOptions) {
    return;
  }

  const now = Date.now();
  if (now - lastVideoRestartAt < 5000) {
    return;
  }

  lastVideoRestartAt = now;
  clientStatus.textContent = `${reason}，正在尝试恢复视频流...`;
  videoRestartTimer = setTimeout(() => {
    videoRestartTimer = null;
    if (clientPeer) {
      suppressVideoRestart = true;
      clientPeer.close();
      clientPeer = null;
      setTimeout(() => {
        suppressVideoRestart = false;
      }, 500);
    }
    clearViewer();
    window.remoteDesktop.sendClientSignal({ kind: 'restart-video' });
  }, 1200);
}

async function updateConnectionStats() {
  if (!clientPeer) {
    return;
  }

  const stats = await clientPeer.getStats();
  let inbound = null;
  let candidatePair = null;
  stats.forEach((report) => {
    if (report.type === 'inbound-rtp' && report.kind === 'video') {
      inbound = report;
    } else if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
      candidatePair = report;
    }
  });

  if (!inbound) {
    return;
  }

  const now = inbound.timestamp;
  const bytes = inbound.bytesReceived || 0;
  const frames = inbound.framesDecoded || 0;
  const lost = inbound.packetsLost || 0;
  const hadPreviousStats = Boolean(previousInboundStats);
  let bitrateText = '-- Mbps';
  let fpsText = '-- fps';
  let bitrateMbps = 0;
  let fps = 0;
  let lostDelta = 0;
  if (hadPreviousStats) {
    const seconds = Math.max(0.001, (now - previousInboundStats.timestamp) / 1000);
    bitrateMbps = (bytes - previousInboundStats.bytesReceived) * 8 / seconds / 1_000_000;
    fps = (frames - previousInboundStats.framesDecoded) / seconds;
    lostDelta = Math.max(0, lost - previousInboundStats.packetsLost);
    bitrateText = `${Math.max(0, bitrateMbps).toFixed(1)} Mbps`;
    fpsText = `${Math.max(0, fps).toFixed(0)} fps`;

    const bytesDelta = bytes - previousInboundStats.bytesReceived;
    const framesDelta = frames - previousInboundStats.framesDecoded;
    if (bytesDelta > 64 * 1024 && framesDelta <= 0) {
      stalledVideoSamples += 1;
    } else {
      stalledVideoSamples = 0;
    }

    if (stalledVideoSamples >= 4) {
      stalledVideoSamples = 0;
      scheduleVideoRestart('视频解码卡住');
    }
  }

  previousInboundStats = {
    timestamp: now,
    bytesReceived: bytes,
    framesDecoded: frames,
    packetsLost: lost
  };

  const width = inbound.frameWidth || viewer.videoWidth || 0;
  const height = inbound.frameHeight || viewer.videoHeight || 0;
  const jitterMs = Number.isFinite(inbound.jitter) ? Math.round(inbound.jitter * 1000) : 0;
  const rttMs = candidatePair && Number.isFinite(candidatePair.currentRoundTripTime)
    ? Math.round(candidatePair.currentRoundTripTime * 1000)
    : 0;
  const feedback = {
    rttMs,
    jitterMs,
    fps: Math.round(fps),
    bitrateMbps,
    lostDelta,
    width,
    height
  };
  const quality = qualityLabel(feedback);
  lastQualityLevel = quality.level;

  connectionStats.textContent = `质量 ${quality.text} · ${width}x${height} · ${fpsText} · ${bitrateText} · RTT ${rttMs || '--'}ms · 抖动 ${jitterMs}ms · 丢包 ${lost}`;

  if (Date.now() - lastFeedbackAt > 2000 && hadPreviousStats) {
    lastFeedbackAt = Date.now();
    window.remoteDesktop.sendClientSignal({
      kind: 'network-feedback',
      feedback: {
        ...feedback,
        quality: quality.level
      }
    });
  }
}

async function getDesktopStream(settings) {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    audio: false,
    video: {
      frameRate: { ideal: settings.fps, max: settings.fps },
      width: { ideal: settings.width },
      height: { ideal: settings.height }
    }
  });

  const [track] = stream.getVideoTracks();
  if (track) {
    track.contentHint = settings.lowLatency ? 'motion' : 'detail';
    await track.applyConstraints({
      frameRate: { ideal: settings.fps, max: settings.fps },
      width: { ideal: settings.width },
      height: { ideal: settings.height }
    }).catch(() => {});
  }

  return stream;
}

function tuneSender(sender, settings) {
  const profile = videoProfile(settings);
  const parameters = sender.getParameters();
  parameters.encodings = parameters.encodings && parameters.encodings.length
    ? parameters.encodings
    : [{}];
  parameters.degradationPreference = profile.degradationPreference;
  parameters.encodings[0].maxBitrate = profile.maxBitrate;
  parameters.encodings[0].maxFramerate = settings.fps;
  parameters.encodings[0].scaleResolutionDownBy = 1;
  parameters.encodings[0].priority = 'high';
  parameters.encodings[0].networkPriority = 'high';
  parameters.encodings[0].active = true;
  sender.setParameters(parameters).catch(() => {});
}

function adaptiveProfile(level) {
  if (level === 'bad') {
    return { bitrateFactor: 0.82, label: '不稳定' };
  }
  if (level === 'poor') {
    return { bitrateFactor: 0.9, label: '一般' };
  }
  if (level === 'fair') {
    return { bitrateFactor: 0.96, label: '良好' };
  }
  return { bitrateFactor: 1, label: '优秀' };
}

function applyAdaptiveQuality(feedback) {
  if (!hostPeer || !feedback || !feedback.quality) {
    return;
  }

  if (feedback.quality === hostAdaptiveLevel) {
    return;
  }

  hostAdaptiveLevel = feedback.quality;
  const profile = adaptiveProfile(hostAdaptiveLevel);
  const baseProfile = videoProfile({
    lowLatency: document.getElementById('lowLatencyMode').checked
  });

  for (const sender of hostPeer.getSenders()) {
    if (!sender.track || sender.track.kind !== 'video') {
      continue;
    }

    const parameters = sender.getParameters();
    parameters.encodings = parameters.encodings && parameters.encodings.length ? parameters.encodings : [{}];
    parameters.degradationPreference = baseProfile.degradationPreference;
    parameters.encodings[0].maxBitrate = Math.round(baseProfile.maxBitrate * profile.bitrateFactor);
    parameters.encodings[0].maxFramerate = sender.track.getSettings().frameRate || parameters.encodings[0].maxFramerate;
    parameters.encodings[0].scaleResolutionDownBy = 1;
    sender.setParameters(parameters).catch(() => {});
  }

  hostStatus.textContent = `视频流已自适应：${profile.label}`;
}

async function startHostStream() {
  stopHostStream();
  hostAdaptiveLevel = 'good';
  const settings = await window.remoteDesktop.getCaptureSettings();
  hostStream = await getDesktopStream(settings);
  hostPeer = new RTCPeerConnection(peerConfig);

  for (const track of hostStream.getTracks()) {
    tuneSender(hostPeer.addTrack(track, hostStream), settings);
  }

  hostPeer.onicecandidate = (event) => {
    if (event.candidate) {
      window.remoteDesktop.sendHostSignal({
        kind: 'ice-candidate',
        candidate: serializeCandidate(event.candidate)
      });
    }
  };

  hostPeer.onconnectionstatechange = () => {
    if (['failed', 'closed', 'disconnected'].includes(hostPeer.connectionState)) {
      hostStatus.textContent = '视频流已断开';
    }
  };

  const offer = await hostPeer.createOffer({
    offerToReceiveAudio: false,
    offerToReceiveVideo: false
  });
  const profile = videoProfile(settings);
  offer.sdp = preferVideoCodec(offer.sdp, profile.codecOrder, profile);
  await hostPeer.setLocalDescription(offer);
  window.remoteDesktop.sendHostSignal({
    kind: 'offer',
    description: serializeDescription(hostPeer.localDescription),
    screenWidth: settings.screenWidth,
    screenHeight: settings.screenHeight
  });
  hostStatus.textContent = '视频流已启动';
}

async function handleHostSignal(signal) {
  if (!signal) {
    return;
  }

  if (signal.kind === 'client-connected') {
    try {
      await startHostStream();
    } catch (error) {
      hostStatus.textContent = `视频流启动失败：${error.message}`;
    }
    return;
  }

  if (signal.kind === 'client-disconnected' || signal.kind === 'stop') {
    stopHostStream();
    return;
  }

  if (signal.kind === 'restart-video') {
    try {
      await startHostStream();
    } catch (error) {
      hostStatus.textContent = `视频流恢复失败：${error.message}`;
    }
    return;
  }

  if (!hostPeer) {
    return;
  }

  if (signal.kind === 'answer') {
    await hostPeer.setRemoteDescription(new RTCSessionDescription(signal.description));
  } else if (signal.kind === 'ice-candidate' && signal.candidate) {
    await hostPeer.addIceCandidate(new RTCIceCandidate(signal.candidate)).catch(() => {});
  } else if (signal.kind === 'network-feedback') {
    applyAdaptiveQuality(signal.feedback);
  }
}

async function ensureClientPeer() {
  if (clientPeer) {
    return clientPeer;
  }

  clientPeer = new RTCPeerConnection(peerConfig);
  clientPeer.ontrack = (event) => {
    const [stream] = event.streams;
    if (stream) {
      viewer.srcObject = stream;
      viewer.play().catch(() => {});
    }
  };
  clientPeer.onicecandidate = (event) => {
    if (event.candidate) {
      window.remoteDesktop.sendClientSignal({
        kind: 'ice-candidate',
        candidate: serializeCandidate(event.candidate)
      });
    }
  };
  clientPeer.onconnectionstatechange = () => {
    if (clientPeer.connectionState === 'connected') {
      clientStatus.textContent = '视频流已连接';
      startStatsMonitor();
    } else if (['failed', 'closed', 'disconnected'].includes(clientPeer.connectionState)) {
      clientStatus.textContent = '视频流已断开';
      stopStatsMonitor();
      scheduleVideoRestart('视频流已断开');
    }
  };

  return clientPeer;
}

async function handleClientSignal(signal) {
  if (!signal) {
    return;
  }

  if (signal.kind === 'offer') {
    if (clientPeer) {
      suppressVideoRestart = true;
      clientPeer.close();
      clientPeer = null;
      setTimeout(() => {
        suppressVideoRestart = false;
      }, 500);
    }
    remoteWidth = signal.screenWidth || 1;
    remoteHeight = signal.screenHeight || 1;
    const peer = await ensureClientPeer();
    await peer.setRemoteDescription(new RTCSessionDescription(signal.description));
    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    window.remoteDesktop.sendClientSignal({
      kind: 'answer',
      description: serializeDescription(peer.localDescription)
    });
  } else if (signal.kind === 'ice-candidate' && signal.candidate) {
    const peer = await ensureClientPeer();
    await peer.addIceCandidate(new RTCIceCandidate(signal.candidate)).catch(() => {});
  }
}

showHost.addEventListener('click', () => setMode('host'));
showClient.addEventListener('click', () => setMode('client'));
showHost.addEventListener('click', refreshCaptureSources);

if (!hasNativeBridge) {
  browserWarning.hidden = false;
  hostStatus.textContent = '预览模式：请打开打包后的 App 启动被控端';
  clientStatus.textContent = '预览模式：请打开打包后的 App 连接远程设备';
  document.querySelectorAll('#hostForm button[type="submit"], #stopHost, #clientForm button[type="submit"], #disconnectClient')
    .forEach((control) => {
      control.disabled = true;
    });
}

toggleHostPassword.addEventListener('click', () => {
  const shouldShow = hostPassword.type === 'password';
  hostPassword.type = shouldShow ? 'text' : 'password';
  toggleHostPassword.textContent = shouldShow ? '隐藏' : '显示';
});

regenerateHostPassword.addEventListener('click', () => {
  hostPassword.value = generatePassword();
  hostPassword.type = 'text';
  toggleHostPassword.textContent = '隐藏';
});

hostForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!hasNativeBridge) {
    hostStatus.textContent = '请打开打包后的 App 使用完整功能';
    return;
  }
  hostStatus.textContent = '正在启动...';
  hostAddresses.innerHTML = '';

  try {
    const result = await window.remoteDesktop.hostStart({
      port: document.getElementById('hostPort').value,
      password: hostPassword.value,
      displayId: hostDisplay.value,
      fps: document.getElementById('hostFps').value,
      resolution: document.getElementById('hostResolution').value,
      quality: document.getElementById('hostQuality').value,
      lowLatency: document.getElementById('lowLatencyMode').checked,
      syncClipboard: document.getElementById('syncClipboardHost').checked,
      allowedIps: allowedIps.value,
      requireApproval: document.getElementById('requireApproval').checked
    });

    hostStatus.textContent = `已启动，监听端口 ${result.port}`;
    for (const address of result.addresses) {
      const item = document.createElement('li');
      item.textContent = `${address}:${result.port}`;
      hostAddresses.appendChild(item);
    }
  } catch (error) {
    hostStatus.textContent = error.message;
  }
});

stopHost.addEventListener('click', async () => {
  if (!hasNativeBridge) {
    hostStatus.textContent = '请打开打包后的 App 使用停止功能';
    return;
  }
  stopHostStream();
  hostControlConnected = false;
  updateFileButtons();
  await window.remoteDesktop.hostStop();
});

lanHosts.addEventListener('change', applySelectedLanHost);
connectionHistory.addEventListener('change', applySelectedHistory);

scanLan.addEventListener('click', async () => {
  if (!hasNativeBridge) {
    clientStatus.textContent = '请打开打包后的 App 使用扫描功能';
    return;
  }

  clientStatus.textContent = '正在扫描局域网设备，可能需要几秒...';
  try {
    const hosts = await window.remoteDesktop.scanLan({
      port: document.getElementById('clientPort').value
    });
    updateLanHosts(hosts);
    clientStatus.textContent = hosts.length ? `发现 ${hosts.length} 台设备` : '暂未发现设备：请确认被控端已启动，且防火墙允许该端口';
  } catch (error) {
    clientStatus.textContent = `扫描失败：${error.message}`;
  }
});

diagnoseClient.addEventListener('click', async () => {
  if (!hasNativeBridge) {
    clientStatus.textContent = '请打开打包后的 App 使用诊断功能';
    return;
  }

  clientStatus.textContent = '正在诊断连接...';
  try {
    const result = await window.remoteDesktop.diagnoseConnection({
      host: document.getElementById('clientHost').value,
      port: document.getElementById('clientPort').value
    });
    clientStatus.textContent = result.message;
  } catch (error) {
    clientStatus.textContent = `诊断失败：${error.message}`;
  }
});

clientForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!hasNativeBridge) {
    clientStatus.textContent = '请打开打包后的 App 使用连接功能';
    return;
  }
  clientStatus.textContent = '正在连接...';
  stopClientStream();
  viewer.focus();

  try {
    allowReconnect = true;
    isConnecting = true;
    reconnectAttempt = 0;
    lastClientConnectOptions = {
      host: document.getElementById('clientHost').value,
      port: document.getElementById('clientPort').value,
      password: document.getElementById('clientPassword').value,
      syncClipboard: true
    };
    await window.remoteDesktop.connect(lastClientConnectOptions);
    saveConnectionHistoryEntry({
      host: lastClientConnectOptions.host,
      port: lastClientConnectOptions.port,
      name: lastClientConnectOptions.host
    });
  } catch (error) {
    clientStatus.textContent = error.message;
    scheduleReconnect();
  } finally {
    isConnecting = false;
  }
});

disconnectClient.addEventListener('click', async () => {
  if (!hasNativeBridge) {
    clientStatus.textContent = '请打开打包后的 App 使用断开功能';
    return;
  }
  cancelReconnect();
  stopClientStream();
  clientControlConnected = false;
  updateFileButtons();
  await window.remoteDesktop.disconnect();
});

viewer.addEventListener('loadedmetadata', () => {
  if (!remoteWidth || remoteWidth === 1) {
    remoteWidth = viewer.videoWidth || 1;
  }
  if (!remoteHeight || remoteHeight === 1) {
    remoteHeight = viewer.videoHeight || 1;
  }
});

viewer.addEventListener('mouseleave', () => {
  remoteCursor.hidden = true;
});

viewer.addEventListener('mousemove', (event) => {
  if (!hasNativeBridge) {
    return;
  }

  sendRemoteMouseMove(viewerPoint(event));
});

viewer.addEventListener('mousedown', (event) => {
  event.preventDefault();
  if (!hasNativeBridge) {
    return;
  }
  viewer.focus();
  isPointerDown = true;
  window.remoteDesktop.sendMouse({
    event: 'down',
    button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
    ...viewerPoint(event)
  });
});

viewer.addEventListener('mouseup', (event) => {
  event.preventDefault();
  if (!hasNativeBridge) {
    return;
  }
  isPointerDown = false;
  window.remoteDesktop.sendMouse({
    event: 'up',
    button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
    ...viewerPoint(event)
  });
});

viewer.addEventListener('wheel', (event) => {
  event.preventDefault();
  if (!hasNativeBridge) {
    return;
  }
  window.remoteDesktop.sendMouse({
    event: 'wheel',
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaMode: event.deltaMode,
    ...viewerPoint(event)
  });
}, { passive: false });

viewer.addEventListener('contextmenu', (event) => event.preventDefault());

toggleFullscreen.addEventListener('click', () => {
  toggleViewerFullscreen().catch(() => {});
});

restartVideo.addEventListener('click', () => {
  if (!hasNativeBridge || !clientControlConnected) {
    clientStatus.textContent = '连接成功后才能刷新画面';
    return;
  }
  scheduleVideoRestart('手动刷新画面');
});

viewerMode.addEventListener('change', applyViewerMode);
hideLocalCursor.addEventListener('change', applyCursorMode);
qualityPreset.addEventListener('change', () => setQualityPreset(qualityPreset.value));
document.getElementById('hostFps').addEventListener('input', markCustomPreset);
document.getElementById('hostResolution').addEventListener('change', markCustomPreset);
document.getElementById('lowLatencyMode').addEventListener('change', markCustomPreset);
hostDisplay.addEventListener('focus', refreshCaptureSources);
saveHostPrefs.addEventListener('click', () => {
  saveCurrentHostPreferences().catch((error) => {
    hostStatus.textContent = `保存失败：${error.message}`;
  });
});
kickClient.addEventListener('click', async () => {
  if (hasNativeBridge) {
    await window.remoteDesktop.kickClient();
  }
});
hostSendFile.addEventListener('click', () => {
  sendFile('host').catch(() => {});
});
clientSendFile.addEventListener('click', () => {
  sendFile('client').catch(() => {});
});
hostCancelFile.addEventListener('click', () => {
  cancelFileTransfer('host').catch(() => {});
});
clientCancelFile.addEventListener('click', () => {
  cancelFileTransfer('client').catch(() => {});
});
sendAltTab.addEventListener('click', () => sendShortcut('alt-tab'));
sendCtrlAltDel.addEventListener('click', () => sendShortcut('ctrl-alt-del'));
sendWin.addEventListener('click', () => sendShortcut('win'));
sendCopy.addEventListener('click', () => sendShortcut('copy'));
sendPaste.addEventListener('click', () => sendShortcut('paste'));
sendScreenshot.addEventListener('click', () => sendShortcut('screenshot'));
sendLock.addEventListener('click', () => sendShortcut('lock'));
sendTaskManager.addEventListener('click', () => sendShortcut('task-manager'));

document.addEventListener('fullscreenchange', () => {
  toggleFullscreen.textContent = document.fullscreenElement ? '退出全屏' : '全屏';
});

document.addEventListener('keydown', (event) => sendKeyboardEvent(event, 'down'), true);
document.addEventListener('keyup', (event) => sendKeyboardEvent(event, 'up'), true);

if (hasNativeBridge) {
  window.remoteDesktop.onHostSignal((signal) => {
    handleHostSignal(signal).catch((error) => {
      hostStatus.textContent = `视频信令失败：${error.message}`;
    });
  });
  window.remoteDesktop.onClientSignal((signal) => {
    handleClientSignal(signal).catch((error) => {
      clientStatus.textContent = `视频信令失败：${error.message}`;
    });
  });
  window.remoteDesktop.onClientStatus((status) => {
    clientStatus.textContent = status.message;
    if (status.state === 'connected') {
      clientControlConnected = true;
      updateFileButtons();
      reconnectAttempt = 0;
    }
    if (['disconnected', 'error'].includes(status.state)) {
      clientControlConnected = false;
      activeFileTransfers.client = null;
      updateFileButtons();
      stopClientStream();
      scheduleReconnect();
    }
  });
  window.remoteDesktop.onHostStatus((status) => {
    hostStatus.textContent = status.message;
    if (status.state === 'client-connected') {
      hostControlConnected = true;
      updateFileButtons();
      hostFileStatus.textContent = '已连接，可发送文件';
    } else if (['client-disconnected', 'stopped', 'error', 'rejected'].includes(status.state)) {
      hostControlConnected = false;
      activeFileTransfers.host = null;
      updateFileButtons();
    }
  });
  window.remoteDesktop.onFileStatus((status) => {
    const target = status.side === 'host' ? hostFileStatus : clientFileStatus;
    target.textContent = status.message;
    setFileTransferState(status);
  });
  window.remoteDesktop.onLanHosts(updateLanHosts);
}

hostPassword.value = generatePassword();
applyViewerMode();
applyCursorMode();
updateFileButtons();
installDropToSend(document.body, 'client');
installDropToSend(hostPanel, 'host');
renderConnectionHistory();
refreshCaptureSources();
loadHostPreferences().catch(() => {});
