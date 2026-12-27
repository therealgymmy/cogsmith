/**
 * react-native-ble-plx implementation of TrainerTransport.
 * API shapes verified against installed react-native-ble-plx 3.5.1 types
 * (node_modules/react-native-ble-plx/src/index.d.ts), not from memory.
 *
 * Only constructed on a real device build. In the simulator / mock mode the
 * app uses MockTrainerTransport instead, so importing this file must stay
 * side-effect free: the BleManager is created lazily on first use.
 */

import { BleManager, State, type Device } from 'react-native-ble-plx';
import {
  base64ToBytes,
  bytesToBase64,
  CHAR_CONTROL_POINT,
  CHAR_FEATURE,
  CHAR_INDOOR_BIKE_DATA,
  CHAR_POWER_RANGE,
  CHAR_RESISTANCE_RANGE,
  FTMS_SERVICE,
} from './ftms';
import type { FoundDevice, TrainerTransport } from './trainerCore';

let sharedManager: BleManager | null = null;
/** One BleManager for trainer + controller; two managers fight on iOS. */
export function getBleManager(): BleManager {
  if (!sharedManager) sharedManager = new BleManager();
  return sharedManager;
}

export const BLUETOOTH_OFF_MESSAGE =
  'Bluetooth is off. Turn it on in Control Centre, then tap Scan.';
export const BLUETOOTH_PERMISSION_MESSAGE =
  'Bluetooth permission denied. Enable it in Settings > Cogsmith > Bluetooth, then tap Scan.';
export const BLUETOOTH_UNSUPPORTED_MESSAGE =
  'Bluetooth is not supported on this device';

/**
 * Wait until BLE is usable, with a clear immediate error for the states
 * the rider can fix (off / permission) instead of a silent 10s hang that
 * looks like "trainer not found". Unknown/Resetting are transient, so
 * those wait briefly for a settled state.
 */
export async function waitForBluetoothPoweredOn(): Promise<void> {
  const manager = getBleManager();
  const current = await manager.state();
  if (current === State.PoweredOn) return;
  if (current === State.Unsupported) throw new Error(BLUETOOTH_UNSUPPORTED_MESSAGE);
  if (current === State.Unauthorized) throw new Error(BLUETOOTH_PERMISSION_MESSAGE);
  if (current === State.PoweredOff) throw new Error(BLUETOOTH_OFF_MESSAGE);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      subscription.remove();
      reject(new Error(BLUETOOTH_OFF_MESSAGE));
    }, 5000);
    const subscription = manager.onStateChange((state) => {
      if (state === State.PoweredOn) {
        clearTimeout(timer);
        subscription.remove();
        resolve();
      } else if (state === State.Unauthorized) {
        clearTimeout(timer);
        subscription.remove();
        reject(new Error(BLUETOOTH_PERMISSION_MESSAGE));
      } else if (state === State.PoweredOff) {
        clearTimeout(timer);
        subscription.remove();
        reject(new Error(BLUETOOTH_OFF_MESSAGE));
      } else if (state === State.Unsupported) {
        clearTimeout(timer);
        subscription.remove();
        reject(new Error(BLUETOOTH_UNSUPPORTED_MESSAGE));
      }
    }, true);
  });
}

/**
 * Map a ble-plx scan-callback error to a clear, id-free message.
 * BleErrorCode: 100 unsupported, 101 unauthorized, 102 powered off.
 * Raw ble-plx messages can embed device ids, so they are not surfaced.
 */
export function bluetoothScanError(error: unknown): Error {
  const code = (error as { errorCode?: unknown } | null)?.errorCode;
  const text = error instanceof Error ? error.message.toLowerCase() : '';
  if (code === 101 || text.includes('unauthorized') || text.includes('permission')) {
    return new Error(BLUETOOTH_PERMISSION_MESSAGE);
  }
  if (code === 102 || text.includes('powered off') || text.includes('bluetooth is off')) {
    return new Error(BLUETOOTH_OFF_MESSAGE);
  }
  if (code === 100 || text.includes('unsupported')) {
    return new Error(BLUETOOTH_UNSUPPORTED_MESSAGE);
  }
  return new Error(
    `Bluetooth scan failed${typeof code === 'number' ? ` (code ${code})` : ''}. Tap Scan to try again.`,
  );
}

export class BleTrainerTransport implements TrainerTransport {
  private deviceId: string | null = null;

  private getManager(): BleManager {
    return getBleManager();
  }

  async scan(
    onDevice: (device: FoundDevice) => void,
    onError?: (error: Error) => void,
  ): Promise<void> {
    await waitForBluetoothPoweredOn();
    const seen = new Map<string, FoundDevice>();
    await this.getManager().startDeviceScan(
      [FTMS_SERVICE],
      { allowDuplicates: false },
      (error, device) => {
        if (error) {
          onError?.(bluetoothScanError(error));
          return;
        }
        if (!device) return;
        const found: FoundDevice = {
          id: device.id,
          name: device.name ?? device.localName ?? 'FTMS trainer',
          rssi: device.rssi ?? null,
        };
        const previous = seen.get(found.id);
        if (!previous || previous.rssi !== found.rssi) {
          seen.set(found.id, found);
          onDevice(found);
        }
      },
    );
  }

  stopScan(): void {
    void this.getManager().stopDeviceScan().catch(() => undefined);
  }

  async connect(id: string): Promise<void> {
    const manager = this.getManager();
    const device: Device = await manager.connectToDevice(id, {
      timeout: 15000,
    });
    this.deviceId = device.id;
    await device.discoverAllServicesAndCharacteristics();
  }

  async disconnect(): Promise<void> {
    if (!this.deviceId) return;
    const id = this.deviceId;
    this.deviceId = null;
    await this.getManager().cancelDeviceConnection(id);
  }

  private requireDeviceId(): string {
    if (!this.deviceId) throw new Error('not connected to a trainer');
    return this.deviceId;
  }

  private monitor(
    characteristicUUID: string,
    cb: (bytes: Uint8Array) => void,
  ): Promise<() => void> {
    const subscription = this.getManager().monitorCharacteristicForDevice(
      this.requireDeviceId(),
      FTMS_SERVICE,
      characteristicUUID,
      (error, characteristic) => {
        if (error || !characteristic?.value) return;
        cb(base64ToBytes(characteristic.value));
      },
    );
    return Promise.resolve(() => subscription.remove());
  }

  subscribeIndoorBikeData(cb: (bytes: Uint8Array) => void): Promise<() => void> {
    return this.monitor(CHAR_INDOOR_BIKE_DATA, cb);
  }

  subscribeControlPoint(cb: (bytes: Uint8Array) => void): Promise<() => void> {
    return this.monitor(CHAR_CONTROL_POINT, cb);
  }

  async writeControlPoint(bytes: Uint8Array): Promise<void> {
    await this.getManager().writeCharacteristicWithResponseForDevice(
      this.requireDeviceId(),
      FTMS_SERVICE,
      CHAR_CONTROL_POINT,
      bytesToBase64(bytes),
    );
  }

  private async readCharacteristic(uuid: string): Promise<Uint8Array | null> {
    try {
      const characteristic =
        await this.getManager().readCharacteristicForDevice(
          this.requireDeviceId(),
          FTMS_SERVICE,
          uuid,
        );
      return characteristic.value ? base64ToBytes(characteristic.value) : null;
    } catch {
      return null;
    }
  }

  readFeature(): Promise<Uint8Array | null> {
    return this.readCharacteristic(CHAR_FEATURE);
  }

  readPowerRange(): Promise<Uint8Array | null> {
    return this.readCharacteristic(CHAR_POWER_RANGE);
  }

  readResistanceRange(): Promise<Uint8Array | null> {
    return this.readCharacteristic(CHAR_RESISTANCE_RANGE);
  }

  onDisconnect(cb: () => void): () => void {
    const subscription = this.getManager().onDeviceDisconnected(
      this.requireDeviceId(),
      () => {
        this.deviceId = null;
        cb();
      },
    );
    return () => subscription.remove();
  }
}
