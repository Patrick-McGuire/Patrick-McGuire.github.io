'use strict';

const EVENT_TYPE_NAMES = ['NONE', 'DECODED', 'DECODING_FAILED', 'SLEEP_FAILED', 'BATTERY_STATUS', 'BUFFER_OVERFLOW', 'BOOT', 'RECORD_START'];
// Mirrors testMessages[] in include/ars.h — hex values shown green in the log.
const TEST_MESSAGES = new Set([
  0x1A3F, 0xB27D, 0x4C88, 0x73E1, 0x9D42,
  0x0F3C, 0x56A9, 0xE204, 0x3B7F, 0x8C15,
]);
// Bit 0 (NONE) is filtered separately on device; only the real event types are user-toggleable.
const EVENT_TOGGLE_BITS = [1, 2, 3, 4, 5, 6, 7];
// Decode a DECODED event's attribute byte into consensus telemetry:
// [candidates:3 bits][voteScore:5 bits]. voteScore is the winner's agreement
// normalized to 0..31 (fraction of the offsets scanned that voted for it); the
// per-frame denominator isn't stored, so we show the fraction as a percentage
// rather than an un-recoverable absolute vote count. Returns "Nc/P%".
function formatDecodedAttr(attr) {
  const candidates = (attr >> 5) & 0x07;
  const voteScore = attr & 0x1F;
  const agreePct = Math.round((voteScore / 31) * 100);
  return `${candidates}c/${agreePct}%`;
}

// --- Bluetooth (BLE) transport -----------------------------------------
// Device's Bluetooth module is an Ebyte E104-BT5005A running transparent-
// UART firmware. It exposes one GATT service with two characteristics:
//   FFF0 service
//   FFF1 "SLAVE CHANNEL" (read/notify) -- device -> browser
//   FFF2 "MAST CHANNEL"  (read/write)  -- browser -> device
// Firmware sets AT+NAME=ITD-MODEM-<id> on boot, but Chrome's service/name
// filters aren't reliable against this module's advertising data (validated
// against real hardware), so requestDevice() lists every nearby BLE device
// and the user picks the right one by name.
const BLE_SERVICE_UUID = '0000fff0-0000-1000-8000-00805f9b34fb';
const BLE_NOTIFY_UUID = '0000fff1-0000-1000-8000-00805f9b34fb';
const BLE_WRITE_UUID = '0000fff2-0000-1000-8000-00805f9b34fb';
const BLE_WRITE_CHUNK_SIZE = 20;

// Adapts a BLE notify characteristic to the ReadableStreamDefaultReader
// shape ({read, cancel, releaseLock}) so readLoop() doesn't need to care
// which transport it's reading from.
class BleReader {
  constructor() {
    this._queue = [];
    this._waiting = null;
    this._closed = false;
  }
  push(chunk) {
    if (this._waiting) {
      const resolve = this._waiting;
      this._waiting = null;
      resolve({ value: chunk, done: false });
    } else {
      this._queue.push(chunk);
    }
  }
  read() {
    if (this._queue.length) return Promise.resolve({ value: this._queue.shift(), done: false });
    if (this._closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => { this._waiting = resolve; });
  }
  cancel() {
    this._closed = true;
    if (this._waiting) {
      const resolve = this._waiting;
      this._waiting = null;
      resolve({ value: undefined, done: true });
    }
  }
  releaseLock() {}
}

// Adapts a BLE write characteristic to the WritableStreamDefaultWriter
// shape ({write, releaseLock}) used by send(). Chunked to BLE_WRITE_CHUNK_SIZE
// since a single GATT write is limited to the negotiated ATT MTU.
//
// Web Bluetooth allows only one in-flight GATT operation per device --
// overlapping writeValue() calls throw "GATT operation already in
// progress". send() callers fire sends back-to-back without awaiting each
// one (fine for USB, where the WritableStream queues for us), so writes are
// queued here instead of relying on every call site to serialize itself.
class BleWriter {
  constructor(characteristic) {
    this._char = characteristic;
    this._chain = Promise.resolve();
  }
  write(data) {
    const run = () => this._writeChunks(data);
    this._chain = this._chain.then(run, run);
    return this._chain;
  }
  async _writeChunks(data) {
    // Per spec, writeValueWithoutResponse() exists on every characteristic
    // regardless of whether the peripheral actually supports it -- the
    // browser is supposed to reject the *call* at runtime if not, not omit
    // the method. So `'writeValueWithoutResponse' in this._char` (which
    // this used to check) doesn't actually tell you anything; the real
    // answer is the characteristic's declared properties. This module's
    // write characteristic (FFF2) is documented read/write only (no
    // write-without-response), and a strict implementation enforcing that
    // is exactly what turns into "a network error occurred" here.
    const preferWithoutResponse = !!(this._char.properties && this._char.properties.writeWithoutResponse);
    for (let offset = 0; offset < data.length; offset += BLE_WRITE_CHUNK_SIZE) {
      const chunk = data.slice(offset, offset + BLE_WRITE_CHUNK_SIZE);
      if (preferWithoutResponse) {
        await this._char.writeValueWithoutResponse(chunk);
      } else {
        await this._char.writeValue(chunk);
      }
    }
  }
  releaseLock() {}
}

const $ = (id) => document.getElementById(id);
const ui = {
  status: $('status'), dot: $('dot'),
  connectBtn: $('connectBtn'), connectBluetoothBtn: $('connectBluetoothBtn'), disconnectBtn: $('disconnectBtn'),
  deviceTime: $('deviceTime'), deviceUnix: $('deviceUnix'), timeDrift: $('timeDrift'),
  readTimeBtn: $('readTimeBtn'), syncTimeBtn: $('syncTimeBtn'), autoSyncTime: $('autoSyncTime'),
  battery: $('battery'), readBatBtn: $('readBatBtn'),
  txMessage: $('txMessage'), txSendBtn: $('txSendBtn'), txStatus: $('txStatus'), txOwnIdBtn: $('txOwnIdBtn'), txRepeatBtn: $('txRepeatBtn'),
  motorPanel: $('motorPanel'), motorState: $('motorState'), motorPos: $('motorPos'), motorTarget: $('motorTarget'),
  motorCurrent: $('motorCurrent'), motorTach: $('motorTach'), motorWake: $('motorWake'), motorMode: $('motorMode'),
  motorOpenBtn: $('motorOpenBtn'), motorCloseBtn: $('motorCloseBtn'), motorStopBtn: $('motorStopBtn'), motorZeroBtn: $('motorZeroBtn'),
  motorCalOpenBtn: $('motorCalOpenBtn'),
  motorPot: $('motorPot'), motorJogPulses: $('motorJogPulses'), motorJogBtn: $('motorJogBtn'), motorBackBtn: $('motorBackBtn'),
  motorGotoPos: $('motorGotoPos'), motorGotoBtn: $('motorGotoBtn'),
  sleepNowSeconds: $('sleepNowSeconds'), sleepNowBtn: $('sleepNowBtn'), keepUiMode: $('keepUiMode'),
  cfgVersion: $('cfgVersion'),
  cfgId: $('cfgId'), cfgSleep: $('cfgSleep'), cfgAwake: $('cfgAwake'), cfgState: $('cfgState'),
  cfgEvents: $('cfgEvents'), cfgEventsCurrent: $('cfgEventsCurrent'),
  cfgIdCurrent: $('cfgIdCurrent'),
  cfgSleepCurrent: $('cfgSleepCurrent'),
  cfgAwakeCurrent: $('cfgAwakeCurrent'),
  cfgStateCurrent: $('cfgStateCurrent'),
  setIdBtn: $('setIdBtn'), setSleepBtn: $('setSleepBtn'), setAwakeBtn: $('setAwakeBtn'), setStateBtn: $('setStateBtn'),
  setEventsBtn: $('setEventsBtn'),
  readConfigBtn: $('readConfigBtn'),
  logCount: $('logCount'), logBody: $('logBody'), logEmpty: $('logEmpty'),
  readLogCountBtn: $('readLogCountBtn'), dumpLogBtn: $('dumpLogBtn'),
  downloadCsvBtn: $('downloadCsvBtn'), clearLogTableBtn: $('clearLogTableBtn'),
  clearDeviceLogBtn: $('clearDeviceLogBtn'),
  console: $('console'), consoleInput: $('consoleInput'),
  consoleSendBtn: $('consoleSendBtn'), consoleClearBtn: $('consoleClearBtn'), consoleDownloadBtn: $('consoleDownloadBtn'),
  consoleForm: $('consoleForm'), unsupported: $('unsupported'),
};

const state = {
  port: null, reader: null, writer: null,
  rxBuf: '', readLoop: null,
  config: null, deviceUnix: null, deviceUnixReadAt: null,
  logEntries: [],
  shouldReconnect: false,
  lastDeviceInfo: null,
  reconnectTimer: null,
  transport: null,      // 'usb' | 'bluetooth' | null -- which transport is live right now
  lastTransport: null,  // sticky across disconnects, picks the reconnect strategy
  bleDevice: null,       // live BluetoothDevice, cleared on disconnect
  lastBleDevice: null,   // sticky BluetoothDevice, reused to retry the same device
  ack: { config: 0, time: 0, bat: 0, log: 0 }, // Date.now() of the last time each response tag was seen
};
const RECONNECT_INTERVAL_MS = 1000;
// tag (from "MSG:\tTAG ...") -> state.ack key, for the read-only "getter" queries
const ACK_KEY_BY_TAG = { CONFIG: 'config', TIME: 'time', BAT: 'bat', LOG: 'log' };
const GETTER_CMD_BY_ACK_KEY = { config: '--config', time: '--time', bat: '--bat', log: '--log' };

// Everything shown in the console, with the time it arrived, for "Download".
const consoleHistory = [];
function log(text, cls) {
  consoleHistory.push([Date.now(), text]);
  const span = document.createElement('span');
  span.textContent = text + '\n';
  if (cls) span.className = cls;
  ui.console.appendChild(span);
  ui.console.scrollTop = ui.console.scrollHeight;
}

function setConnected(connected) {
  ui.status.textContent = connected ? 'Connected' : 'Disconnected';
  ui.dot.classList.toggle('connected', connected);
  if (window.ITD && window.ITD.onConnection) window.ITD.onConnection(connected);
  ui.connectBtn.disabled = connected || !navigator.serial;
  ui.connectBluetoothBtn.disabled = connected || !navigator.bluetooth;
  ui.disconnectBtn.disabled = !connected;
  const ctrls = [
    ui.readTimeBtn, ui.syncTimeBtn, ui.readBatBtn, ui.readConfigBtn,
    ui.setIdBtn, ui.setSleepBtn, ui.setAwakeBtn, ui.setStateBtn, ui.setEventsBtn,
    ui.cfgId, ui.cfgSleep, ui.cfgAwake, ui.cfgState,
    ui.readLogCountBtn, ui.dumpLogBtn, ui.clearLogTableBtn, ui.clearDeviceLogBtn,
    ui.consoleInput, ui.consoleSendBtn,
    ui.txMessage, ui.txSendBtn, ui.txOwnIdBtn,
    ui.motorOpenBtn, ui.motorCloseBtn, ui.motorStopBtn, ui.motorZeroBtn, ui.motorCalOpenBtn,
    ui.motorJogPulses, ui.motorJogBtn, ui.motorBackBtn, ui.motorGotoPos, ui.motorGotoBtn,
    ui.sleepNowSeconds, ui.sleepNowBtn, ui.keepUiMode,
  ];
  ctrls.forEach(el => el.disabled = !connected);
  // Repeat stays clickable while the link is down mid-transmission, so it can always be stopped.
  ui.txRepeatBtn.disabled = !connected && !repeat.active;
  if (connected) repeatOnLinkUp();
  // Motor status poll (ITS_THAT_DEEP and later builds answer --motor; older ones just print an
  // error, which is harmless): 4 Hz while the motor is moving, 1 Hz otherwise. Also keeps the
  // Bluetooth link marked active. The pot is on the driver board rail, so it is only polled in
  // UI mode (--pot does not extend UI mode when it is already on). "Keep UI mode on" re-sends
  // --mode -ui every 20 s, inside the board's 35 s UI timeout.
  clearInterval(state.motorPoll);
  state.motorPollAt = 0;
  state.motorMode = null;
  state.keepUiAt = 0;
  state.motorPoll = connected ? setInterval(() => {
    if (ui.keepUiMode.checked && Date.now() - state.keepUiAt >= 20000) {
      state.keepUiAt = Date.now();
      sendQuiet('--mode -ui');
    }
    const moving = state.motorState === 'opening' || state.motorState === 'closing';
    if (!moving && Date.now() - state.motorPollAt < 1000) return;
    state.motorPollAt = Date.now();
    sendQuiet('--motor');
    if (state.motorMode === 'ui') sendQuiet('--pot');
  }, 250) : null;
  ui.autoSyncTime.disabled = connected;
  ui.cfgEvents.querySelectorAll('input[type="checkbox"]').forEach(el => el.disabled = !connected);
}

async function openAndStart(port) {
  await port.open({ baudRate: 115200 });
  state.port = port;
  state.writer = port.writable.getWriter();
  state.reader = port.readable.getReader();
  state.rxBuf = '';
  state.lastDeviceInfo = port.getInfo();
  state.transport = 'usb';
  state.lastTransport = 'usb';
  state.shouldReconnect = true;
  setConnected(true);
  log('[connected]', 'tx');
  state.readLoop = readLoop();
  // Initial pull
  setTimeout(() => {
    if (ui.autoSyncTime.checked) syncTimeToNow();
    requestInitialData();
  }, 100);
}

async function connect() {
  if (!navigator.serial) {
    ui.unsupported.style.display = 'block';
    return;
  }
  try {
    const port = await navigator.serial.requestPort();
    await openAndStart(port);
  } catch (e) {
    log('[connect failed: ' + e.message + ']', 'err');
  }
}

function requestInitialData() {
  state.ack = { config: 0, time: 0, bat: 0, log: 0 };
  // Fired concurrently -- each retries independently until acked (see
  // sendUntilAcked); the underlying writer already serializes the actual
  // wire sends, so these don't race each other.
  for (const ackKey of Object.keys(GETTER_CMD_BY_ACK_KEY)) {
    sendUntilAcked(ackKey);
  }
}

// On Linux (BlueZ) gatt.connect() often resolves and then the link drops before
// service discovery ("GATT Server is disconnected. Cannot retrieve services"),
// especially on the first attempt or with stale cached GATT data. Windows
// doesn't do this. So: connect, give BlueZ a moment, and if discovery fails
// (or the link dropped) reconnect and try again a few times.
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function discoverBleWithRetry(device) {
  const attempts = 4;
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      if (!device.gatt.connected) await device.gatt.connect();
      await sleepMs(i === 1 ? 500 : 1000);
      if (!device.gatt.connected) throw new Error('GATT Server is disconnected');
      const service = await device.gatt.getPrimaryService(BLE_SERVICE_UUID);
      const notifyChar = await service.getCharacteristic(BLE_NOTIFY_UUID);
      const writeChar = await service.getCharacteristic(BLE_WRITE_UUID);
      return { notifyChar, writeChar };
    } catch (e) {
      lastErr = e;
      log('[bluetooth attempt ' + i + '/' + attempts + ' failed: ' + e.message + ']', 'err');
      try { if (device.gatt.connected) device.gatt.disconnect(); } catch (_) {}
      await sleepMs(500);
    }
  }
  throw lastErr;
}

async function openBluetoothDevice(device) {
  const { notifyChar, writeChar } = await discoverBleWithRetry(device);

  const bleReader = new BleReader();
  notifyChar.addEventListener('characteristicvaluechanged', (e) => {
    const v = e.target.value;
    bleReader.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  });
  await notifyChar.startNotifications();

  // Reused on auto-reconnect (same device object) -- avoid stacking listeners.
  device.removeEventListener('gattserverdisconnected', handleConnectionLost);
  device.addEventListener('gattserverdisconnected', handleConnectionLost);

  state.port = null;
  state.bleDevice = device;
  state.lastBleDevice = device;
  state.reader = bleReader;
  state.writer = new BleWriter(writeChar);
  state.rxBuf = '';
  state.transport = 'bluetooth';
  state.lastTransport = 'bluetooth';
  state.shouldReconnect = true;
  setConnected(true);
  log('[connected via bluetooth: ' + (device.name || device.id) + ']', 'tx');
  state.readLoop = readLoop();
  setTimeout(() => {
    if (ui.autoSyncTime.checked) syncTimeToNow();
    requestInitialData();
  }, 100);
}

async function connectBluetooth() {
  if (!navigator.bluetooth) {
    ui.unsupported.style.display = 'block';
    return;
  }
  let device;
  try {
    // acceptAllDevices (rather than a services/name filter) is what's been
    // validated against the real module -- Chrome's filter matching isn't
    // reliable against its advertising data, so the user picks the right
    // device by name (set to ITD-MODEM-<id> by the firmware) from the list.
    device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: [BLE_SERVICE_UUID],
    });
    await openBluetoothDevice(device);
  } catch (e) {
    log('[bluetooth connect failed: ' + e.message + ']', 'err');
    // If gatt.connect() succeeded but a later setup step (service/characteristic
    // discovery, startNotifications()) threw, state.bleDevice never got set --
    // without this, the device stays connected at the OS/Bluetooth level with
    // nothing in our UI able to see or disconnect it.
    if (device && device.gatt && device.gatt.connected) {
      try { device.gatt.disconnect(); } catch (_) {}
    }
  }
}

async function disconnect() {
  repeatStop('disconnected');
  state.shouldReconnect = false;
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  try {
    if (state.reader) {
      try { await state.reader.cancel(); } catch (_) {}
      try { state.reader.releaseLock(); } catch (_) {}
    }
    if (state.writer) {
      try { state.writer.releaseLock(); } catch (_) {}
    }
    if (state.transport === 'usb' && state.port) {
      try { await state.port.close(); } catch (_) {}
    } else if (state.transport === 'bluetooth' && state.bleDevice) {
      try { state.bleDevice.removeEventListener('gattserverdisconnected', handleConnectionLost); } catch (_) {}
      try { if (state.bleDevice.gatt.connected) state.bleDevice.gatt.disconnect(); } catch (_) {}
    }
  } catch (e) {
    log('[disconnect error: ' + e.message + ']', 'err');
  } finally {
    state.port = state.reader = state.writer = state.bleDevice = null;
    state.transport = null;
    setConnected(false);
    log('[disconnected]', 'tx');
  }
}

// Called when the connection is lost involuntarily (cable unplugged, device
// out of range, reset, etc.) -- also fires as the 'gattserverdisconnected'
// listener for the Bluetooth path.
function handleConnectionLost() {
  if (!state.port && !state.reader && !state.writer) return;
  log('[connection lost]', 'warn');
  try { state.reader && state.reader.releaseLock(); } catch (_) {}
  try { state.writer && state.writer.releaseLock(); } catch (_) {}
  if (state.bleDevice) {
    try { state.bleDevice.removeEventListener('gattserverdisconnected', handleConnectionLost); } catch (_) {}
  }
  state.port = state.reader = state.writer = state.bleDevice = null;
  state.transport = null;
  state.rxBuf = '';
  setConnected(false);
  if (state.shouldReconnect) scheduleReconnect();
}

function scheduleReconnect() {
  if (state.reconnectTimer || !state.shouldReconnect) return;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    tryReconnect();
  }, RECONNECT_INTERVAL_MS);
}

async function tryReconnect() {
  if (!state.shouldReconnect || state.reader) return;
  if (state.lastTransport === 'bluetooth') {
    if (!state.lastBleDevice) {
      scheduleReconnect();
      return;
    }
    try {
      log('[reconnecting...]', 'tx');
      await openBluetoothDevice(state.lastBleDevice);
    } catch (_) {
      scheduleReconnect();
    }
    return;
  }
  try {
    const ports = await navigator.serial.getPorts();
    const target = ports.find(p => {
      const info = p.getInfo();
      return state.lastDeviceInfo
          && info.usbVendorId === state.lastDeviceInfo.usbVendorId
          && info.usbProductId === state.lastDeviceInfo.usbProductId;
    });
    if (!target) {
      scheduleReconnect();
      return;
    }
    log('[reconnecting...]', 'tx');
    await openAndStart(target);
  } catch (_) {
    // Device probably still enumerating; try again.
    scheduleReconnect();
  }
}

async function readLoop() {
  const decoder = new TextDecoder();
  try {
    while (state.reader) {
      const { value, done } = await state.reader.read();
      if (done) break;
      state.rxBuf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = state.rxBuf.indexOf('\n')) >= 0) {
        const line = state.rxBuf.slice(0, idx).replace(/\r$/, '');
        state.rxBuf = state.rxBuf.slice(idx + 1);
        if (line.length === 0) continue;
        handleLine(line);
      }
    }
  } catch (e) {
    if (state.transport) log('[read error: ' + e.message + ']', 'err');
  } finally {
    // The reader returned done or threw — almost always means the device went away.
    // Don't fire if we're already cleaned up (user-initiated disconnect path).
    if (state.shouldReconnect) handleConnectionLost();
  }
}

async function send(cmd) {
  if (!state.writer) return;
  log('> ' + cmd, 'tx');
  const data = new TextEncoder().encode(cmd + '\n');
  try {
    await state.writer.write(data);
  } catch (e) {
    log('[send error: ' + e.message + ']', 'err');
  }
}

// Like send() but kept out of the console: for the periodic --motor poll.
async function sendQuiet(cmd) {
  if (!state.writer) return;
  try { await state.writer.write(new TextEncoder().encode(cmd + '\n')); } catch (e) {}
}

// Retries a read-only "getter" command (--config/--time/--bat/--log) until
// its response tag is actually seen, rather than assuming one send == one
// answer. Needed because Bluetooth's raw UART link can drop/garble a command
// if it lands while the device is mid-decode (see IntegratedParser.h);
// resending a read-only query is always safe. No-op for USB, which doesn't
// have this failure mode -- retries there just never trigger past attempt 1.
async function sendUntilAcked(ackKey, { retries = 6, intervalMs = 1000 } = {}) {
  const cmd = GETTER_CMD_BY_ACK_KEY[ackKey];
  for (let attempt = 0; attempt < retries; attempt++) {
    if (!state.writer) return false;
    const requestedAt = Date.now();
    await send(cmd);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    if (state.ack[ackKey] >= requestedAt) return true;
  }
  return false;
}

function syncTimeToNow() {
  const now = Math.floor(Date.now() / 1000);
  send('--time -setUnix ' + now);
}

function handleLine(line) {
  // High-volume LOGENTRY lines skip the console (already going to the table)
  // to avoid DOM pressure during large dumps that can stall the read loop.
  const isLogEntry = line.startsWith('MSG:\tLOGENTRY ');
  // Motor status arrives every second; keep it out of the console unless it is an error.
  const isMotor = line.startsWith('MSG:\tMOTOR ') || line.startsWith('MSG:\tPOT ');
  const isMotorPollNoise = /Invalid message: .*--(motor|pot)\s*$/.test(line);   // the bare polls only, not -jog etc.
  // UI log dumps (--uilog) go to whoever asked (the ITD page's motor log tab), not the console.
  const isUiLog = line.startsWith('MSG:\tUILOG ');
  if (isUiLog && window.ITD && window.ITD.onUiLogLine) window.ITD.onUiLogLine(line.slice('MSG:\tUILOG '.length));

  // The reply to a "Keep UI mode on" --mode -ui, not to one typed in the console.
  const isKeepUiReply = line.startsWith('MSG:\tMODE ') && Date.now() - state.keepUiAt < 3000;
  if (!isLogEntry && !isMotor && !isMotorPollNoise && !isUiLog && !isKeepUiReply) {
    let cls = null;
    if (line.startsWith('ERROR:')) {
      cls = 'err';
      if (repeat.active && /transmit disabled/i.test(line)) repeatStop('this build cannot transmit');
    }
    else if (line.startsWith('WARN:')) cls = 'warn';
    log(line, cls);
  }

  // Parse our structured MSG: lines.
  // Format: "MSG:\tTAG key=val key=val ..."
  if (!line.startsWith('MSG:')) return;
  const body = line.slice(line.indexOf('\t') + 1).trim();
  const parts = body.split(/\s+/);
  if (parts.length === 0) return;
  const tag = parts[0];
  const kv = {};
  for (let i = 1; i < parts.length; ++i) {
    const eq = parts[i].indexOf('=');
    if (eq > 0) kv[parts[i].slice(0, eq)] = parts[i].slice(eq + 1);
  }
  switch (tag) {
    case 'TIME': handleTime(kv); break;
    case 'CONFIG': handleConfig(kv); break;
    case 'EVENTS': handleEvents(kv); break;
    case 'BAT': handleBat(kv); break;
    case 'LOG': handleLogCount(kv); break;
    case 'LOGENTRY': handleLogEntry(kv); break;
    case 'LOGEND': handleLogEnd(); break;
    case 'LOGCLEARED': handleLogCleared(); break;
    case 'TRANSMIT': handleTransmit(kv); break;
    case 'TRANSMITDONE': handleTransmitDone(); break;
    case 'MOTOR': handleMotor(kv); break;
    case 'POT': handlePot(kv); break;
  }
  const ackKey = ACK_KEY_BY_TAG[tag];
  if (ackKey) state.ack[ackKey] = Date.now();
}

function handleMotor(kv) {
  const num = (v, d) => (Number.isFinite(parseFloat(v)) ? parseFloat(v).toFixed(d) : '—');
  ui.motorState.textContent = kv.state || '—';
  state.motorState = kv.state;
  state.motorMode = kv.mode;
  if (kv.mode !== 'ui') ui.motorPot.textContent = 'off (driver board rail is off outside UI mode)';
  if (ui.motorMode) {
    ui.motorMode.textContent = kv.mode === 'ui' ? 'UI (driver board on, mic off; ' + (kv.ui_left_s ?? '?') + ' s left)'
      : kv.mode === 'mic' ? 'Mic (listening + recording, driver board off)' : '—';
  }
  const duty = '(duty ' + Math.round(100 * (parseFloat(kv.duty) || 0)) + '%)';
  if (kv.remaining_ms !== undefined) {
    // Timed build (no encoder): show the move time left instead of pulses.
    ui.motorPos.textContent = 'timed move (no encoder)';
    ui.motorTarget.textContent = num(kv.remaining_ms / 1000, 1) + ' s left';
    ui.motorTach.textContent = 'off  ' + duty;
  } else {
    const SRC = { pot: 'from the pot', enc: 'encoder (pot not calibrated)', enc_pot_lost: 'encoder (pot lost)', pot_off: 'pot off outside UI mode' };
    ui.motorPos.textContent = (kv.pos ?? '—') + ' pulses' + (kv.src ? '  (' + (SRC[kv.src] || kv.src) + ')' : '');
    ui.motorTarget.textContent = (kv.target ?? '—') + ' pulses';
    ui.motorTach.textContent = num(kv.tach_hz, 1) + ' Hz  ' + duty;
  }
  ui.motorCurrent.textContent = num(kv.current, 3) + ' A';
  // A falling uptime means the board rebooted (e.g. a brown-out when the motor starts).
  const up = parseInt(kv.up, 10);
  if (Number.isFinite(up) && Number.isFinite(state.motorUp) && up + 2 < state.motorUp) {
    log('[board rebooted: reset cause ' + (kv.reset || '?') + ']', 'err');
  }
  state.motorUp = up;
  ui.motorWake.textContent = (kv.wake || '—') + '  (last reset: ' + (kv.reset || '—') + ', up ' + (Number.isFinite(up) ? up + ' s' : '—') + ')';
}

// "POT connected=1" comes once per --pot, then "POT raw=... pos=..." (10 Hz with -watch).
function handlePot(kv) {
  if (kv.connected !== undefined) { state.potConnected = kv.connected === '1'; return; }
  // Builds with the pot as the reference add trusted/cal_*; cal_open < 0 = not calibrated yet.
  let cal = '';
  if (kv.cal_open !== undefined) {
    cal = parseInt(kv.cal_open, 10) < 0 ? '  — not calibrated (Zero at closed, move to open, then Cal open)'
      : '  — cal ' + kv.cal_closed + '…' + kv.cal_open + (kv.trusted === '1' ? ', in use' : ', not usable here (encoder only)');
  }
  ui.motorPot.textContent = (kv.raw ?? '—') + ' / 1023  at ' + (kv.pos ?? '—') + ' pulses'
    + (state.potConnected === false ? '  (not connected?)' : '') + cal;
}

function handleTransmit(kv) {
  ui.txStatus.textContent = (repeat.active ? 'repeat #' + repeat.count + ': ' : '') + 'transmitting: ' + (kv.message ?? '?');
  ui.txSendBtn.disabled = true;
}

function handleTransmitDone() {
  ui.txStatus.textContent = 'done';
  ui.txSendBtn.disabled = !state.writer;
  repeatOnTxEnd();
}

// ---- Repeat: send the same message again REPEAT_GAP_MS after each transmission ends ----------
// All on this side; the board just sees --transmit each time. A USB board detaches while it
// transmits and the page reconnects when it is back, so the end of a transmission is whichever
// comes first: TRANSMITDONE, or the link coming back up after dropping. A board that neither
// drops nor answers (nothing to transmit with) is covered by REPEAT_FALLBACK_MS.
const REPEAT_GAP_MS = 4000;          // the gap the test transmitters use between messages
const REPEAT_FALLBACK_MS = 30000;
const repeat = { active: false, message: null, count: 0, awaitingEnd: false, sendWhenUp: false,
                 gapTimer: null, fallbackTimer: null };

function repeatStatus(text) { ui.txStatus.textContent = text; }

function repeatSend() {
  if (!repeat.active) return;
  if (!state.writer) { repeat.sendWhenUp = true; repeatStatus('repeat: waiting for the link'); return; }
  repeat.sendWhenUp = false;
  repeat.count++;
  repeat.awaitingEnd = true;
  clearTimeout(repeat.fallbackTimer);
  repeat.fallbackTimer = setTimeout(() => {
    if (repeat.active && repeat.awaitingEnd && state.writer) repeatOnTxEnd();
  }, REPEAT_FALLBACK_MS);
  send('--transmit ' + repeat.message);
  repeatStatus('repeat #' + repeat.count + ': transmitting ' + repeat.message);
}

function repeatOnTxEnd() {
  if (!repeat.active || !repeat.awaitingEnd) return;
  repeat.awaitingEnd = false;
  clearTimeout(repeat.fallbackTimer);
  clearTimeout(repeat.gapTimer);
  repeatStatus('repeat #' + repeat.count + ' done, next in ' + REPEAT_GAP_MS / 1000 + ' s');
  repeat.gapTimer = setTimeout(repeatSend, REPEAT_GAP_MS);
}

// The link is (back) up: that ends a transmission that took it down, or lets a send go out that
// came due while it was down.
function repeatOnLinkUp() {
  if (!repeat.active) return;
  if (repeat.awaitingEnd) repeatOnTxEnd();
  else if (repeat.sendWhenUp) setTimeout(repeatSend, 500);   // after the reconnect's own queries
}

function repeatStart() {
  const v = parseInt(ui.txMessage.value, 10);
  if (!Number.isFinite(v) || v < 0 || v > 65535) return alert('Invalid message (0–65535)');
  Object.assign(repeat, { active: true, message: v, count: 0, awaitingEnd: false, sendWhenUp: false });
  ui.txRepeatBtn.textContent = 'Stop repeat';
  ui.txRepeatBtn.classList.remove('secondary');
  ui.txRepeatBtn.classList.add('danger');
  repeatSend();
}

function repeatStop(why) {
  const was = repeat.active;
  repeat.active = repeat.awaitingEnd = repeat.sendWhenUp = false;
  clearTimeout(repeat.gapTimer);
  clearTimeout(repeat.fallbackTimer);
  ui.txRepeatBtn.textContent = 'Repeat';
  ui.txRepeatBtn.classList.remove('danger');
  ui.txRepeatBtn.classList.add('secondary');
  ui.txRepeatBtn.disabled = !state.writer;
  if (was) {
    repeatStatus('repeat stopped after ' + repeat.count + (why ? ' (' + why + ')' : ''));
    log('[repeat stopped after ' + repeat.count + ' transmissions' + (why ? ': ' + why : '') + ']', 'tx');
  }
}

function handleTime(kv) {
  const unix = parseInt(kv.unix, 10);
  if (!Number.isFinite(unix)) return;
  state.deviceUnix = unix;
  state.deviceUnixReadAt = Date.now();
  ui.deviceUnix.textContent = unix;
  ui.deviceTime.textContent = new Date(unix * 1000).toISOString().replace('T', ' ').replace(/\..+$/, ' UTC');
  const drift = unix - Math.floor(Date.now() / 1000);
  ui.timeDrift.textContent = (drift >= 0 ? '+' : '') + drift + ' s';
}

const STATE_NAMES = ['UNRELEASED', 'RELEASING', 'RELEASED'];
function handleConfig(kv) {
  state.config = {
    version: parseInt(kv.version, 10),
    id: parseInt(kv.id, 10),
    sleep: parseInt(kv.sleep, 10),
    awake: parseInt(kv.awake, 10),
    stateValue: parseInt(kv.state, 10),
    events: parseInt(kv.events, 10),
  };
  ui.cfgVersion.textContent = state.config.version;
  ui.cfgIdCurrent.textContent = 'current: ' + state.config.id;
  ui.cfgSleepCurrent.textContent = 'current: ' + state.config.sleep;
  ui.cfgAwakeCurrent.textContent = 'current: ' + state.config.awake;
  const stateName = STATE_NAMES[state.config.stateValue] || ('?' + state.config.stateValue);
  ui.cfgStateCurrent.textContent = 'current: ' + state.config.stateValue + ' (' + stateName + ')';
  if (document.activeElement !== ui.cfgId) ui.cfgId.value = state.config.id;
  if (document.activeElement !== ui.cfgSleep) ui.cfgSleep.value = state.config.sleep;
  if (document.activeElement !== ui.cfgAwake) ui.cfgAwake.value = state.config.awake;
  if (document.activeElement !== ui.cfgState) ui.cfgState.value = String(state.config.stateValue);
  if (Number.isFinite(state.config.events)) applyEventsMask(state.config.events);
}

function handleEvents(kv) {
  const mask = parseInt(kv.mask, 10);
  if (Number.isFinite(mask)) {
    if (state.config) state.config.events = mask;
    applyEventsMask(mask);
  }
}

function buildEventCheckboxes() {
  const frag = document.createDocumentFragment();
  for (const bit of EVENT_TOGGLE_BITS) {
    const wrap = document.createElement('label');
    wrap.style.cssText = 'display: inline-flex; align-items: center; gap: 4px; font-family: var(--mono); font-size: 12px;';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.bit = String(bit);
    cb.disabled = true;
    wrap.appendChild(cb);
    const txt = document.createElement('span');
    txt.textContent = EVENT_TYPE_NAMES[bit];
    wrap.appendChild(txt);
    frag.appendChild(wrap);
  }
  ui.cfgEvents.innerHTML = '';
  ui.cfgEvents.appendChild(frag);
}

function applyEventsMask(mask) {
  const u32 = (mask >>> 0);
  ui.cfgEvents.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    if (document.activeElement === cb) return;
    const bit = parseInt(cb.dataset.bit, 10);
    cb.checked = (u32 & (1 << bit)) !== 0;
  });
  ui.cfgEventsCurrent.textContent = 'current: 0x' + u32.toString(16).padStart(8, '0');
}

function readEventsMaskFromUi() {
  let mask = state.config && Number.isFinite(state.config.events) ? (state.config.events >>> 0) : 0xFFFFFFFF;
  ui.cfgEvents.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    const bit = parseInt(cb.dataset.bit, 10);
    if (cb.checked) mask |= (1 << bit);
    else mask &= ~(1 << bit);
  });
  return mask >>> 0;
}

function handleBat(kv) {
  const v = parseFloat(kv.volts);
  ui.battery.textContent = Number.isFinite(v) ? v.toFixed(3) + ' V' : '—';
}

function handleLogCount(kv) {
  const n = parseInt(kv.count, 10);
  ui.logCount.textContent = 'count: ' + (Number.isFinite(n) ? n : '?');
}

let dumpInProgress = false;
function handleLogEntry(kv) {
  if (!dumpInProgress) {
    state.logEntries = [];
    dumpInProgress = true;
  }
  state.logEntries.push({
    idx: parseInt(kv.idx, 10),
    type: parseInt(kv.type, 10),
    attr: parseInt(kv.attr, 10),
    time: parseInt(kv.time, 10),
    value: parseInt(kv.value, 10),
  });
  // Defer DOM rendering until LOGEND to keep the read loop responsive.
}

function handleLogEnd() {
  dumpInProgress = false;
  // Build all rows in one DocumentFragment, then a single insert.
  // Newest at top: iterate entries in reverse.
  const frag = document.createDocumentFragment();
  for (let i = state.logEntries.length - 1; i >= 0; --i) {
    frag.appendChild(buildLogRow(state.logEntries[i]));
  }
  ui.logBody.innerHTML = '';
  ui.logBody.appendChild(frag);
  ui.logEmpty.style.display = state.logEntries.length === 0 ? 'block' : 'none';
  ui.downloadCsvBtn.disabled = state.logEntries.length === 0;
  log('[dump complete: ' + state.logEntries.length + ' entries]', 'tx');
  if (window.ITD && window.ITD.onEventLog) window.ITD.onEventLog(state.logEntries.slice());
}

function handleLogCleared() {
  state.logEntries = [];
  ui.logBody.innerHTML = '';
  ui.logEmpty.style.display = 'block';
  ui.downloadCsvBtn.disabled = true;
  ui.logCount.textContent = 'count: 0';
  log('[device log cleared]', 'tx');
}

function buildLogRow(e) {
  const tr = document.createElement('tr');
  const typeName = EVENT_TYPE_NAMES[e.type] || ('TYPE_' + e.type);
  const dateStr = e.time > 0 ? new Date(e.time * 1000).toISOString().replace('T', ' ').replace(/\..+$/, '') : '—';
  let attrStr = String(e.attr);
  if (typeName === 'DECODED') {
    attrStr = formatDecodedAttr(e.attr);
  }
  const valU16 = e.value & 0xFFFF;
  const valHex = '0x' + valU16.toString(16).toUpperCase().padStart(4, '0');
  const valBin = valU16.toString(2).padStart(16, '0');
  const hexStyle = TEST_MESSAGES.has(valU16) ? ' style="color: var(--good)"' : '';
  tr.innerHTML = `<td>${e.idx}</td><td>${typeName}</td><td>${attrStr}</td><td>${dateStr}</td><td>${e.time}</td><td>${e.value}</td><td${hexStyle}>${valHex}</td><td>${valBin}</td>`;
  return tr;
}

function downloadCsv() {
  const rows = [['idx', 'type_id', 'type_name', 'attr', 'unix', 'iso_utc', 'value', 'value_hex', 'value_bin']];
  for (const e of state.logEntries) {
    const typeName = EVENT_TYPE_NAMES[e.type] || '';
    let attrStr = String(e.attr);
    if (typeName === 'DECODED') {
      attrStr = formatDecodedAttr(e.attr);
    }
    const valU16 = e.value & 0xFFFF;
    const valHex = '0x' + valU16.toString(16).toUpperCase().padStart(4, '0');
    const valBin = valU16.toString(2).padStart(16, '0');
    rows.push([
      e.idx, e.type, typeName, attrStr, e.time,
      e.time > 0 ? new Date(e.time * 1000).toISOString() : '', e.value, valHex, valBin,
    ]);
  }
  const csv = rows.map(r => r.join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ars_event_log_' + new Date().toISOString().replace(/[:.]/g, '-') + '.csv';
  a.click();
  URL.revokeObjectURL(url);
}

// Wire up UI
ui.connectBtn.addEventListener('click', connect);
ui.connectBluetoothBtn.addEventListener('click', connectBluetooth);
ui.disconnectBtn.addEventListener('click', disconnect);
ui.readTimeBtn.addEventListener('click', () => sendUntilAcked('time'));
ui.syncTimeBtn.addEventListener('click', syncTimeToNow);
ui.readBatBtn.addEventListener('click', () => sendUntilAcked('bat'));
ui.readConfigBtn.addEventListener('click', () => sendUntilAcked('config'));
ui.setIdBtn.addEventListener('click', () => {
  const v = parseInt(ui.cfgId.value, 10);
  if (!Number.isFinite(v) || v < 0 || v > 65535) return alert('Invalid ID');
  send('--id -set ' + v);
  setTimeout(() => sendUntilAcked('config'), 100);
});
ui.setSleepBtn.addEventListener('click', () => {
  const v = parseInt(ui.cfgSleep.value, 10);
  if (!Number.isFinite(v) || v < 0 || v > 65535) return alert('Invalid sleep');
  send('--sleep -set ' + v);
  setTimeout(() => sendUntilAcked('config'), 100);
});
ui.setAwakeBtn.addEventListener('click', () => {
  const v = parseInt(ui.cfgAwake.value, 10);
  if (!Number.isFinite(v) || v < 0 || v > 65535) return alert('Invalid awake');
  send('--awake -set ' + v);
  setTimeout(() => sendUntilAcked('config'), 100);
});
ui.setStateBtn.addEventListener('click', () => {
  const v = parseInt(ui.cfgState.value, 10);
  if (!Number.isFinite(v) || v < 0 || v > 2) return alert('Invalid state');
  send('--state -set ' + v);
  setTimeout(() => sendUntilAcked('config'), 100);
});
ui.setEventsBtn.addEventListener('click', () => {
  const mask = readEventsMaskFromUi();
  send('--events -mask ' + mask);
  setTimeout(() => sendUntilAcked('config'), 100);
});
ui.readLogCountBtn.addEventListener('click', () => sendUntilAcked('log'));
ui.dumpLogBtn.addEventListener('click', () => {
  state.logEntries = [];
  ui.logBody.innerHTML = '';
  ui.logEmpty.style.display = 'block';
  ui.downloadCsvBtn.disabled = true;
  send('--log -dump');
});
ui.downloadCsvBtn.addEventListener('click', downloadCsv);
ui.clearLogTableBtn.addEventListener('click', () => {
  state.logEntries = [];
  ui.logBody.innerHTML = '';
  ui.logEmpty.style.display = 'block';
  ui.downloadCsvBtn.disabled = true;
});
ui.clearDeviceLogBtn.addEventListener('click', () => {
  if (!confirm('Erase all event log entries on the device? This cannot be undone.')) return;
  send('--log -clear');
  // Clearing the EEPROM takes ~1-2s on device; refresh count after a delay
  setTimeout(() => sendUntilAcked('log'), 2500);
});
ui.consoleForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const v = ui.consoleInput.value;
  if (!v) return;
  send(v);
  ui.consoleInput.value = '';
});
ui.txSendBtn.addEventListener('click', () => {
  const v = parseInt(ui.txMessage.value, 10);
  if (!Number.isFinite(v) || v < 0 || v > 65535) return alert('Invalid message (0–65535)');
  send('--transmit ' + v);
});
ui.txRepeatBtn.addEventListener('click', () => (repeat.active ? repeatStop() : repeatStart()));
// Sends the ID this modem is configured with (read from the last --config reply).
ui.txOwnIdBtn.addEventListener('click', () => {
  const id = state.config ? parseInt(state.config.id, 10) : NaN;
  if (!Number.isFinite(id)) { sendUntilAcked('config'); return alert('Config not read yet - press again in a second'); }
  ui.txMessage.value = id;
  send('--transmit ' + id);
});
ui.sleepNowBtn.addEventListener('click', () => {
  const s = parseInt(ui.sleepNowSeconds.value, 10);
  if (!Number.isFinite(s) || s < 5 || s > 3600) return alert('Sleep time must be 5–3600 s');
  send('--sleepnow ' + s);
});
ui.motorOpenBtn.addEventListener('click', () => send('--motor -open'));
ui.motorCloseBtn.addEventListener('click', () => send('--motor -close'));
ui.motorStopBtn.addEventListener('click', () => send('--motor -stop'));
ui.motorCalOpenBtn.addEventListener('click', () => {
  if (confirm('Make HERE the open position, and record the pot here? (Zero at closed first, then move to where open should be, then this.)')) send('--motor -calopen');
});
const jogPulses = () => Math.max(1, Math.min(65535, parseInt(ui.motorJogPulses.value, 10) || 0));
ui.motorJogBtn.addEventListener('click', () => send('--motor -jog ' + jogPulses()));
ui.motorBackBtn.addEventListener('click', () => send('--motor -back ' + jogPulses()));
ui.motorGotoBtn.addEventListener('click', () => {
  const target = parseInt(ui.motorGotoPos.value, 10);
  if (Number.isFinite(target) && target >= 0 && target <= 65535) send('--motor -goto ' + target);
});
ui.motorZeroBtn.addEventListener('click', () => {
  if (confirm('Treat the current motor position as CLOSED (0)?')) send('--motor -zero');
});
ui.consoleClearBtn.addEventListener('click', () => { ui.console.innerHTML = ''; consoleHistory.length = 0; });
// Saves what the console shows (since the last Clear), one line per entry, local time + ms.
ui.consoleDownloadBtn.addEventListener('click', () => {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  };
  const text = consoleHistory.map(([t, line]) => stamp(t) + '  ' + line).join('\n') + '\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = 'ars_console_' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

buildEventCheckboxes();

// Hooks for the ITD page (its other tabs use this connection and the dumped event log).
if (window.ITD) {
  window.ITD.consoleSend = (cmd) => send(cmd);
  window.ITD.isConnected = () => !!state.writer;
}

// Extensions that polyfill navigator.bluetooth (e.g. beacio on iOS Safari)
// typically inject their content script *after* this inline <script> already
// ran, so navigator.bluetooth can still be undefined right here even though
// it shows up a moment later. Recheck for a couple seconds instead of
// locking in a possibly-stale "unsupported" verdict from a single read.
let serialListenerAttached = false;
function updateApiSupportUi() {
  if (state.transport) return; // don't fight setConnected() once a session is live
  ui.unsupported.style.display = (!navigator.serial && !navigator.bluetooth) ? 'block' : 'none';
  ui.connectBtn.disabled = !navigator.serial;
  ui.connectBluetoothBtn.disabled = !navigator.bluetooth;
  if (navigator.serial && !serialListenerAttached) {
    serialListenerAttached = true;
    navigator.serial.addEventListener('disconnect', (e) => {
      if (e.target === state.port) handleConnectionLost();
    });
  }
}
updateApiSupportUi();
let apiSupportChecks = 0;
const apiSupportTimer = setInterval(() => {
  updateApiSupportUi();
  if (++apiSupportChecks >= 15) clearInterval(apiSupportTimer);
}, 200);
