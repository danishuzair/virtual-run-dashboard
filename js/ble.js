/**
 * ble.js — Web Bluetooth (BLE) client for Garmin Forerunner 945 "Virtual Run" mode
 * (and standard BLE HR / RSC sensors), hardened for Bluefy on iOS & desktop Chrome/Edge.
 *
 * Services & Characteristics:
 * - Heart Rate Service (0x180D) -> Heart Rate Measurement (0x2A37)
 * - Running Speed & Cadence Service (0x1814, optional) -> RSC Measurement (0x2A53)
 *
 * Bluefy / iOS Compatibility Notes:
 * - Uses full lowercase 128-bit UUID strings (avoids Bluefy numeric-UUID parsing quirks).
 * - Uses `acceptAllDevices: true` + `optionalServices` so Garmin Virtual Run devices
 *   always appear in iOS CoreBluetooth's device picker even when primary advertisement
 *   packets omit strict 16-bit service UUID lists.
 * - Includes multi-format service/characteristic lookup fallbacks (`128-bit` -> alias ->
 *   `16-bit` -> `getPrimaryServices()` scan) and DataView normalization.
 *
 * Future extension point:
 * - Add FTMS Treadmill Control (Service 0x1826, Treadmill Data 0x2ACD,
 *   Control Point 0x2AD9) in a sibling module (e.g., `js/ftms.js`) to support
 *   automated speed/incline control on Echelon or FTMS-compatible treadmills.
 */

export const BLE_UUIDS = {
  HR_SERVICE: '0000180d-0000-1000-8000-00805f9b34fb',
  HR_SERVICE_NUM: 0x180d,
  HR_SERVICE_ALIAS: 'heart_rate',
  HR_SERVICE_SHORT: '180d',

  HR_MEASUREMENT: '00002a37-0000-1000-8000-00805f9b34fb',
  HR_MEASUREMENT_NUM: 0x2a37,
  HR_MEASUREMENT_ALIAS: 'heart_rate_measurement',
  HR_MEASUREMENT_SHORT: '2a37',

  RSC_SERVICE: '00001814-0000-1000-8000-00805f9b34fb',
  RSC_SERVICE_NUM: 0x1814,
  RSC_SERVICE_ALIAS: 'running_speed_and_cadence',
  RSC_SERVICE_SHORT: '1814',

  RSC_MEASUREMENT: '00002a53-0000-1000-8000-00805f9b34fb',
  RSC_MEASUREMENT_NUM: 0x2a53,
  RSC_MEASUREMENT_ALIAS: 'rsc_measurement',
  RSC_MEASUREMENT_SHORT: '2a53',
};

export const METERS_PER_MILE = 1609.344;
const MIN_MOVING_SPEED_MPS = 0.4; // Below ~0.9 mph (~67:00 min/mi), treat as stopped

function toDataView(raw) {
  if (!raw) return null;
  if (raw instanceof DataView) return raw;
  if (raw instanceof ArrayBuffer) return new DataView(raw);
  if (ArrayBuffer.isView(raw)) {
    return new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

/**
 * Parses BLE Heart Rate Measurement (0x2A37).
 * Supports both 8-bit (flags bit 0 === 0) and 16-bit LE (flags bit 0 === 1) HR formats.
 *
 * @param {DataView|ArrayBuffer|ArrayBufferView} rawValue
 * @returns {{ hr: number, is16Bit: boolean, sensorContact: boolean|null } | null}
 */
export function parseHeartRateMeasurement(rawValue) {
  const dataView = toDataView(rawValue);
  if (!dataView || dataView.byteLength < 2) return null;

  const flags = dataView.getUint8(0);
  const is16Bit = (flags & 0x01) !== 0;

  let hr;
  if (is16Bit) {
    if (dataView.byteLength < 3) return null;
    hr = dataView.getUint16(1, true);
  } else {
    hr = dataView.getUint8(1);
  }

  const contactSupported = (flags & 0x04) !== 0;
  const sensorContact = contactSupported ? (flags & 0x02) !== 0 : null;

  return { hr, is16Bit, sensorContact };
}

/**
 * Parses BLE Running Speed and Cadence Measurement (0x2A53).
 * - Byte 0: Flags (bit 0 = stride length present, bit 1 = total distance present, bit 2 = running)
 * - Bytes 1..2: Instantaneous Speed (uint16 LE, resolution 1/256 m/s)
 * - Byte 3: Instantaneous Cadence (uint8, steps per minute on Garmin Virtual Run)
 *
 * @param {DataView|ArrayBuffer|ArrayBufferView} rawValue
 * @returns {{
 *   speedMps: number,
 *   paceSecPerMile: number|null,
 *   cadence: number,
 *   strideLengthM: number|null,
 *   totalDistanceM: number|null,
 *   isRunning: boolean
 * } | null}
 */
export function parseRscMeasurement(rawValue) {
  const dataView = toDataView(rawValue);
  if (!dataView || dataView.byteLength < 4) return null;

  const flags = dataView.getUint8(0);
  const rawSpeed = dataView.getUint16(1, true);
  const speedMps = rawSpeed / 256;
  const rawCadence = dataView.getUint8(3);
  // BLE RSC (0x2A53) defines cadence in strides/min (~85-95); double to steps/min (~170-190)
  // to match Garmin's watch display, while preserving sensors that already send full spm.
  const cadence = rawCadence > 0 && rawCadence < 125 ? rawCadence * 2 : rawCadence;

  let offset = 4;
  let strideLengthM = null;
  if ((flags & 0x01) !== 0 && dataView.byteLength >= offset + 2) {
    strideLengthM = dataView.getUint16(offset, true) / 100;
    offset += 2;
  }

  let totalDistanceM = null;
  if ((flags & 0x02) !== 0 && dataView.byteLength >= offset + 4) {
    totalDistanceM = dataView.getUint32(offset, true) / 10;
  }

  const paceSecPerMile =
    speedMps >= MIN_MOVING_SPEED_MPS ? METERS_PER_MILE / speedMps : null;

  return {
    speedMps,
    paceSecPerMile,
    cadence,
    strideLengthM,
    totalDistanceM,
    isRunning: (flags & 0x04) !== 0,
  };
}

/**
 * Formats pace in seconds per mile as "M:SS", safely handling 60-second rounding rollover.
 */
export function formatPaceMinPerMile(paceSecPerMile) {
  if (paceSecPerMile === null || paceSecPerMile === undefined || !Number.isFinite(paceSecPerMile)) {
    return '--:--';
  }
  const rounded = Math.round(paceSecPerMile);
  if (rounded <= 0 || rounded > 3600) return '--:--';
  const minutes = Math.floor(rounded / 60);
  const seconds = rounded % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

async function findPrimaryService(server, { uuid128, alias, num, shortHex }) {
  const candidates = [uuid128, alias, num].filter((c) => c !== undefined && c !== null);
  for (const id of candidates) {
    try {
      const svc = await server.getPrimaryService(id);
      if (svc) return svc;
    } catch {
      // Try next UUID representation for Bluefy/CoreBluetooth compatibility.
    }
  }

  // Final fallback: enumerate services and match by 4-char 16-bit UUID suffix.
  if (typeof server.getPrimaryServices === 'function') {
    try {
      const services = await server.getPrimaryServices();
      const match = services.find((s) => String(s.uuid || '').toLowerCase().includes(shortHex));
      if (match) return match;
    } catch {
      // Ignore enumeration errors.
    }
  }
  return null;
}

async function findCharacteristic(service, { uuid128, alias, num, shortHex }) {
  const candidates = [uuid128, alias, num].filter((c) => c !== undefined && c !== null);
  for (const id of candidates) {
    try {
      const ch = await service.getCharacteristic(id);
      if (ch) return ch;
    } catch {
      // Try next UUID format.
    }
  }

  if (typeof service.getCharacteristics === 'function') {
    try {
      const chars = await service.getCharacteristics();
      const match = chars.find((c) => String(c.uuid || '').toLowerCase().includes(shortHex));
      if (match) return match;
    } catch {
      // Ignore enumeration errors.
    }
  }
  return null;
}

export class BleManager extends EventTarget {
  constructor() {
    super();
    this._device = null;
    this._server = null;
    this._hrChar = null;
    this._rscChar = null;
    this._status = 'disconnected';
    this._hasRsc = false;
    this._manualDisconnect = false;
    this._logs = [];

    this._latest = {
      hr: null,
      speedMps: null,
      paceSecPerMile: null,
      cadence: null,
      totalDistanceM: null,
    };

    this._onHrValue = this._handleHrNotification.bind(this);
    this._onRscValue = this._handleRscNotification.bind(this);
    this._onDisconnected = this._handleGattDisconnected.bind(this);
  }

  static isSupported() {
    return (
      typeof navigator !== 'undefined' &&
      Boolean(navigator.bluetooth) &&
      typeof navigator.bluetooth.requestDevice === 'function'
    );
  }

  get status() {
    return this._status;
  }

  get deviceName() {
    return this._device?.name || 'Garmin Watch';
  }

  get canReconnect() {
    return Boolean(this._device);
  }

  get hasRsc() {
    return this._hasRsc;
  }

  get logs() {
    return [...this._logs];
  }

  _log(message) {
    const time = new Date().toLocaleTimeString([], { hour12: false });
    const entry = `[${time}] ${message}`;
    this._logs.push(entry);
    if (this._logs.length > 25) this._logs.shift();
    this.dispatchEvent(new CustomEvent('log', { detail: { entry, logs: this.logs } }));
  }

  async connect({ scanMode = 'garmin' } = {}) {
    if (!BleManager.isSupported()) {
      const msg = 'Web Bluetooth is unavailable here. On iPhone, open this HTTPS URL in Bluefy.';
      this._log(`ERROR: ${msg}`);
      this._setStatus('error', msg);
      throw new Error(msg);
    }

    this._lastScanMode = scanMode;
    this._manualDisconnect = false;
    this._setStatus('connecting', 'Opening Bluetooth picker...');

    const optionalServices = [BLE_UUIDS.HR_SERVICE, BLE_UUIDS.RSC_SERVICE];
    let requestOptions;
    if (scanMode === 'all') {
      requestOptions = { acceptAllDevices: true, optionalServices };
    } else if (scanMode === 'fitness') {
      requestOptions = {
        filters: [
          { services: [BLE_UUIDS.HR_SERVICE] },
          { services: [BLE_UUIDS.RSC_SERVICE] },
        ],
        optionalServices,
      };
    } else {
      // Default 'garmin': keeps the Bluefy picker focused on Forerunner / Garmin watches
      requestOptions = {
        filters: [
          { namePrefix: 'Forerunner' },
          { namePrefix: 'Garmin' },
        ],
        optionalServices,
      };
    }

    this._log(`Calling requestDevice(mode=${scanMode})...`);

    try {
      const device = await navigator.bluetooth.requestDevice(requestOptions);

      this._log(`Selected device: "${device.name || 'Unnamed'}" (id: ${device.id || 'n/a'})`);
      this._attachDevice(device);
      await this._connectGatt(device);
      return device;
    } catch (err) {
      const isString = typeof err === 'string';
      const errName = isString ? 'Error' : err?.name || 'Error';
      const errMsg = isString ? err : err?.message || String(err || 'Bluetooth connection failed.');
      this._log(`${errName}: ${errMsg}`);

      // User cancelling the Bluefy/Chrome picker is not a fatal error.
      if (
        errName === 'NotFoundError' ||
        errName === 'AbortError' ||
        /cancel/i.test(errMsg)
      ) {
        this._setStatus('disconnected', 'Device selection cancelled.');
        return null;
      }

      const fullMsg = isString ? errMsg : `${errName}: ${errMsg}`;
      this._setStatus('error', fullMsg);
      throw err instanceof Error ? err : new Error(fullMsg);
    }
  }

  async reconnect() {
    if (!BleManager.isSupported()) {
      const msg = 'Web Bluetooth is unavailable in this browser.';
      this._log(`ERROR: ${msg}`);
      this._setStatus('error', msg);
      throw new Error(msg);
    }

    if (!this._device) {
      return this.connect({ scanMode: this._lastScanMode || 'garmin' });
    }

    this._manualDisconnect = false;
    this._setStatus('reconnecting', `Reconnecting to ${this.deviceName}...`);
    this._log(`Attempting direct GATT reconnect to ${this.deviceName}...`);

    try {
      await this._connectGatt(this._device);
      return this._device;
    } catch (err) {
      this._log(`Direct reconnect failed (${err?.message || err}); reopening device picker...`);
      return this.connect({ scanMode: this._lastScanMode || 'garmin' });
    }
  }

  async disconnect() {
    this._manualDisconnect = true;
    await this._cleanupCharacteristics();
    if (this._device?.gatt?.connected) {
      try {
        this._device.gatt.disconnect();
      } catch {
        // Ignore disconnect race errors.
      }
    }
    this._server = null;
    this._hasRsc = false;
    this._log('Disconnected manually.');
    this._setStatus('disconnected', 'Disconnected from watch.');
  }

  _attachDevice(device) {
    if (this._device && this._device !== device) {
      this._device.removeEventListener('gattserverdisconnected', this._onDisconnected);
    }
    this._device = device;
    this._device.removeEventListener('gattserverdisconnected', this._onDisconnected);
    this._device.addEventListener('gattserverdisconnected', this._onDisconnected);
  }

  async _connectGatt(device) {
    await this._cleanupCharacteristics();
    this._latest = {
      hr: null,
      speedMps: null,
      paceSecPerMile: null,
      cadence: null,
      totalDistanceM: null,
    };

    this._log('Connecting GATT server...');
    const server = await device.gatt.connect();
    this._server = server;
    this._log('GATT connected. Discovering services...');

    let connectedServices = 0;

    // 1. Heart Rate Service (0x180D / 0x2A37)
    try {
      const hrService = await findPrimaryService(server, {
        uuid128: BLE_UUIDS.HR_SERVICE,
        alias: BLE_UUIDS.HR_SERVICE_ALIAS,
        num: BLE_UUIDS.HR_SERVICE_NUM,
        shortHex: BLE_UUIDS.HR_SERVICE_SHORT,
      });

      if (hrService) {
        const hrChar = await findCharacteristic(hrService, {
          uuid128: BLE_UUIDS.HR_MEASUREMENT,
          alias: BLE_UUIDS.HR_MEASUREMENT_ALIAS,
          num: BLE_UUIDS.HR_MEASUREMENT_NUM,
          shortHex: BLE_UUIDS.HR_MEASUREMENT_SHORT,
        });
        if (hrChar) {
          this._hrChar = hrChar;
          hrChar.addEventListener('characteristicvaluechanged', this._onHrValue);
          await hrChar.startNotifications();
          connectedServices += 1;
          this._log('Subscribed to Heart Rate (0x2A37).');
        } else {
          this._log('HR service found, but 0x2A37 characteristic missing.');
        }
      } else {
        this._log('Heart Rate service (0x180D) not found on device.');
      }
    } catch (err) {
      this._log(`HR setup error: ${err?.message || err}`);
    }

    // 2. Optional Running Speed & Cadence Service (0x1814 / 0x2A53)
    this._hasRsc = false;
    try {
      const rscService = await findPrimaryService(server, {
        uuid128: BLE_UUIDS.RSC_SERVICE,
        alias: BLE_UUIDS.RSC_SERVICE_ALIAS,
        num: BLE_UUIDS.RSC_SERVICE_NUM,
        shortHex: BLE_UUIDS.RSC_SERVICE_SHORT,
      });

      if (rscService) {
        const rscChar = await findCharacteristic(rscService, {
          uuid128: BLE_UUIDS.RSC_MEASUREMENT,
          alias: BLE_UUIDS.RSC_MEASUREMENT_ALIAS,
          num: BLE_UUIDS.RSC_MEASUREMENT_NUM,
          shortHex: BLE_UUIDS.RSC_MEASUREMENT_SHORT,
        });
        if (rscChar) {
          this._rscChar = rscChar;
          rscChar.addEventListener('characteristicvaluechanged', this._onRscValue);
          await rscChar.startNotifications();
          this._hasRsc = true;
          connectedServices += 1;
          this._log('Subscribed to Running Speed & Cadence (0x2A53).');
        }
      } else {
        this._log('Optional RSC service (0x1814) not present (HR-only mode).');
      }
    } catch (err) {
      this._hasRsc = false;
      this._log(`Optional RSC skipped: ${err?.message || err}`);
    }

    if (connectedServices === 0) {
      throw new Error(
        'No Heart Rate (0x180D) or RSC (0x1814) service found. Make sure your Garmin is on the Virtual Run screen.'
      );
    }

    const detailMsg = this._hasRsc
      ? `Connected to ${this.deviceName} (HR + Pace/Cadence)`
      : `Connected to ${this.deviceName} (HR only)`;
    this._log(detailMsg);
    this._setStatus('connected', detailMsg);
  }

  async _cleanupCharacteristics() {
    if (this._hrChar) {
      try {
        this._hrChar.removeEventListener('characteristicvaluechanged', this._onHrValue);
        if (this._device?.gatt?.connected) {
          await this._hrChar.stopNotifications();
        }
      } catch {
        // Ignore stale GATT cleanup errors.
      }
      this._hrChar = null;
    }

    if (this._rscChar) {
      try {
        this._rscChar.removeEventListener('characteristicvaluechanged', this._onRscValue);
        if (this._device?.gatt?.connected) {
          await this._rscChar.stopNotifications();
        }
      } catch {
        // Ignore stale GATT cleanup errors.
      }
      this._rscChar = null;
    }
  }

  _handleHrNotification(event) {
    const raw = event?.target?.value ?? this._hrChar?.value;
    const parsed = parseHeartRateMeasurement(raw);
    if (!parsed) return;
    this._latest.hr = parsed.hr;
    this._emitTelemetry();
  }

  _handleRscNotification(event) {
    const raw = event?.target?.value ?? this._rscChar?.value;
    const parsed = parseRscMeasurement(raw);
    if (!parsed) return;
    this._latest.speedMps = parsed.speedMps;
    this._latest.paceSecPerMile = parsed.paceSecPerMile;
    this._latest.cadence = parsed.cadence;
    if (parsed.totalDistanceM !== null) {
      this._latest.totalDistanceM = parsed.totalDistanceM;
    }
    this._emitTelemetry();
  }

  _handleGattDisconnected() {
    this._server = null;
    this._hrChar = null;
    this._rscChar = null;
    this._hasRsc = false;

    if (this._manualDisconnect) {
      this._manualDisconnect = false;
      return;
    }

    this._log(`Unexpected disconnect from ${this.deviceName}.`);
    this._setStatus('disconnected', `Connection lost to ${this.deviceName}. Tap Reconnect.`);
  }

  _emitTelemetry() {
    this.dispatchEvent(
      new CustomEvent('telemetry', {
        detail: {
          timestamp: Date.now(),
          hr: this._latest.hr,
          speedMps: this._latest.speedMps,
          paceSecPerMile: this._latest.paceSecPerMile,
          cadence: this._latest.cadence,
          totalDistanceM: this._latest.totalDistanceM,
          source: 'ble',
        },
      })
    );
  }

  _setStatus(status, message = '') {
    this._status = status;
    this.dispatchEvent(
      new CustomEvent('status', {
        detail: {
          status,
          message,
          deviceName: this._device?.name || null,
          canReconnect: this.canReconnect,
          hasRsc: this._hasRsc,
        },
      })
    );
  }
}
