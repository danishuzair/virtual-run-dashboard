/**
 * ble.js — Web Bluetooth (BLE) client for Garmin Forerunner 945 "Virtual Run" mode
 * (and standard BLE HR / RSC sensors), optimized for Bluefy on iOS.
 *
 * Services & Characteristics:
 * - Heart Rate Service (0x180D) -> Heart Rate Measurement (0x2A37)
 * - Running Speed & Cadence Service (0x1814, optional) -> RSC Measurement (0x2A53)
 *
 * Future extension point:
 * - Add FTMS Treadmill Control (Service 0x1826, Treadmill Data 0x2ACD,
 *   Control Point 0x2AD9) in a sibling module (e.g., `js/ftms.js`) to support
 *   automated speed/incline control on Echelon or FTMS-compatible treadmills.
 */

export const BLE_UUIDS = {
  HR_SERVICE: 0x180d,
  HR_MEASUREMENT: 0x2a37,
  RSC_SERVICE: 0x1814,
  RSC_MEASUREMENT: 0x2a53,
};

export const METERS_PER_MILE = 1609.344;
const MIN_MOVING_SPEED_MPS = 0.4; // Below ~0.9 mph (~67:00 min/mi), treat as stopped

/**
 * Parses BLE Heart Rate Measurement (0x2A37).
 * Supports both 8-bit (flags bit 0 === 0) and 16-bit LE (flags bit 0 === 1) HR formats.
 *
 * @param {DataView} dataView
 * @returns {{ hr: number, is16Bit: boolean, sensorContact: boolean|null } | null}
 */
export function parseHeartRateMeasurement(dataView) {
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
 * @param {DataView} dataView
 * @returns {{
 *   speedMps: number,
 *   paceSecPerMile: number|null,
 *   cadence: number,
 *   strideLengthM: number|null,
 *   totalDistanceM: number|null,
 *   isRunning: boolean
 * } | null}
 */
export function parseRscMeasurement(dataView) {
  if (!dataView || dataView.byteLength < 4) return null;

  const flags = dataView.getUint8(0);
  const rawSpeed = dataView.getUint16(1, true);
  const speedMps = rawSpeed / 256;
  const cadence = dataView.getUint8(3);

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
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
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

  async connect() {
    if (!BleManager.isSupported()) {
      const msg = 'Web Bluetooth is unavailable. On iPhone, open this page in Bluefy.';
      this._setStatus('error', msg);
      throw new Error(msg);
    }

    this._manualDisconnect = false;
    this._setStatus('connecting', 'Searching for Garmin Virtual Run...');

    try {
      // Match either 0x180D (HR) or 0x1814 (RSC) in primary advertisements,
      // which improves discovery reliability for Garmin Forerunner 945 in Bluefy.
      const device = await navigator.bluetooth.requestDevice({
        filters: [
          { services: [BLE_UUIDS.HR_SERVICE] },
          { services: [BLE_UUIDS.RSC_SERVICE] },
        ],
        optionalServices: [BLE_UUIDS.HR_SERVICE, BLE_UUIDS.RSC_SERVICE],
      });

      this._attachDevice(device);
      await this._connectGatt(device);
      return device;
    } catch (err) {
      // User cancelling the Bluefy/Chrome picker is not a fatal error.
      if (err && (err.name === 'NotFoundError' || err.name === 'AbortError')) {
        this._setStatus('disconnected', 'Device selection cancelled.');
        return null;
      }
      this._setStatus('error', err?.message || 'Bluetooth connection failed.');
      throw err;
    }
  }

  async reconnect() {
    if (!BleManager.isSupported()) {
      const msg = 'Web Bluetooth is unavailable in this browser.';
      this._setStatus('error', msg);
      throw new Error(msg);
    }

    if (!this._device) {
      return this.connect();
    }

    this._manualDisconnect = false;
    this._setStatus('reconnecting', `Reconnecting to ${this.deviceName}...`);

    try {
      await this._connectGatt(this._device);
      return this._device;
    } catch {
      // Fallback to device picker if cached GATT handle expired on iOS/Bluefy.
      return this.connect();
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

    const server = await device.gatt.connect();
    this._server = server;

    let connectedServices = 0;

    // 1. Heart Rate Service (0x180D / 0x2A37)
    try {
      const hrService = await server.getPrimaryService(BLE_UUIDS.HR_SERVICE);
      const hrChar = await hrService.getCharacteristic(BLE_UUIDS.HR_MEASUREMENT);
      this._hrChar = hrChar;
      hrChar.addEventListener('characteristicvaluechanged', this._onHrValue);
      await hrChar.startNotifications();
      connectedServices += 1;
    } catch (err) {
      console.warn('[BLE] Heart Rate service unavailable on device:', err);
    }

    // 2. Optional Running Speed & Cadence Service (0x1814 / 0x2A53)
    this._hasRsc = false;
    try {
      const rscService = await server.getPrimaryService(BLE_UUIDS.RSC_SERVICE);
      const rscChar = await rscService.getCharacteristic(BLE_UUIDS.RSC_MEASUREMENT);
      this._rscChar = rscChar;
      rscChar.addEventListener('characteristicvaluechanged', this._onRscValue);
      await rscChar.startNotifications();
      this._hasRsc = true;
      connectedServices += 1;
    } catch {
      // Optional service — HR-only watches/straps still work seamlessly.
      this._hasRsc = false;
    }

    if (connectedServices === 0) {
      throw new Error('Connected device exposes neither Heart Rate (0x180D) nor RSC (0x1814).');
    }

    const detailMsg = this._hasRsc
      ? `Connected to ${this.deviceName} (HR + Pace/Cadence)`
      : `Connected to ${this.deviceName} (HR only)`;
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
    const parsed = parseHeartRateMeasurement(event.target.value);
    if (!parsed) return;
    this._latest.hr = parsed.hr;
    this._emitTelemetry();
  }

  _handleRscNotification(event) {
    const parsed = parseRscMeasurement(event.target.value);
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
