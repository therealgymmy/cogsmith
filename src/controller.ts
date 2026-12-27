/**
 * react-native-ble-plx Zwift Ride controller transport.
 * Shares one BleManager with the trainer transport (two managers scanning
 * at once fight each other on iOS).
 * Characteristic UUIDs are resolved from discovery (suffix 0002/0003/0004
 * or properties) because firmware switched service FC82 in Jan 2025 and
 * characteristic forms vary.
 */
import type { Device } from 'react-native-ble-plx';
import { base64ToBytes, bytesToBase64 } from './ftms';
import { bluetoothScanError, getBleManager, waitForBluetoothPoweredOn } from './trainer';
import {
  isRideLeft,
  isZwiftServiceUuid,
  resolveZwiftCharacteristics,
  ZWIFT_SERVICE_NEW,
  ZWIFT_SERVICE_OLD,
} from './zwift';
import type { ControllerTransport } from './controllerCore';
import type { FoundDevice } from './trainerCore';

interface ResolvedChars {
  service: string;
  measurement: string;
  control: string;
  response: string;
  controlWritableWithResponse: boolean;
}

export class BleControllerTransport implements ControllerTransport {
  private deviceId: string | null = null;
  private chars: ResolvedChars | null = null;

  async scan(
    onDevice: (device: FoundDevice) => void,
    onError?: (error: Error) => void,
  ): Promise<void> {
    await waitForBluetoothPoweredOn();
    const seen = new Set<string>();
    await getBleManager().startDeviceScan(
      [ZWIFT_SERVICE_NEW, ZWIFT_SERVICE_OLD],
      { allowDuplicates: false },
      (error, device) => {
        if (error) {
          onError?.(bluetoothScanError(error));
          return;
        }
        if (!device) return;
        const name = device.name ?? device.localName ?? '';
        const mfr = device.manufacturerData ? base64ToBytes(device.manufacturerData) : null;
        // Left controller only; right presses tunnel through it. If the
        // advertisement lacks manufacturer data, accept Zwift SF2 by name.
        if (mfr && !isRideLeft(mfr)) return;
        if (!mfr && !/zwift/i.test(name)) return;
        if (seen.has(device.id)) return;
        seen.add(device.id);
        onDevice({ id: device.id, name: name || 'Zwift Ride controller', rssi: device.rssi ?? null });
      },
    );
  }

  stopScan(): void {
    void getBleManager().stopDeviceScan().catch(() => undefined);
  }

  async connect(id: string): Promise<void> {
    const manager = getBleManager();
    const device: Device = await manager.connectToDevice(id, { timeout: 15000 });
    this.deviceId = device.id;
    await device.discoverAllServicesAndCharacteristics();
    this.chars = await this.resolveChars(device);
  }

  private async resolveChars(device: Device): Promise<ResolvedChars> {
    const services = await device.services();
    const service = services.find((s) => isZwiftServiceUuid(s.uuid));
    if (!service) {
      throw new Error(
        `Zwift controller service not found (saw: ${services.map((s) => s.uuid).join(', ')})`,
      );
    }
    const chars = await service.characteristics();
    const resolved = resolveZwiftCharacteristics(chars);
    if (!resolved) {
      throw new Error(
        `Zwift characteristics incomplete (saw: ${chars.map((c) => c.uuid).join(', ')})`,
      );
    }
    return { service: service.uuid, ...resolved };
  }

  async disconnect(): Promise<void> {
    if (!this.deviceId) return;
    const id = this.deviceId;
    this.deviceId = null;
    this.chars = null;
    await getBleManager().cancelDeviceConnection(id);
  }

  private requireChars(): { deviceId: string; chars: ResolvedChars } {
    if (!this.deviceId || !this.chars) throw new Error('not connected to a controller');
    return { deviceId: this.deviceId, chars: this.chars };
  }

  private monitor(uuid: string, cb: (bytes: Uint8Array) => void): Promise<() => void> {
    const { deviceId, chars } = this.requireChars();
    const subscription = getBleManager().monitorCharacteristicForDevice(
      deviceId,
      chars.service,
      uuid,
      (error, characteristic) => {
        if (error || !characteristic?.value) return;
        cb(base64ToBytes(characteristic.value));
      },
    );
    return Promise.resolve(() => subscription.remove());
  }

  subscribeMeasurement(cb: (bytes: Uint8Array) => void): Promise<() => void> {
    return this.monitor(this.requireChars().chars.measurement, cb);
  }
  subscribeResponse(cb: (bytes: Uint8Array) => void): Promise<() => void> {
    return this.monitor(this.requireChars().chars.response, cb);
  }

  async writeControl(bytes: Uint8Array): Promise<void> {
    const { deviceId, chars } = this.requireChars();
    const manager = getBleManager();
    if (chars.controlWritableWithResponse) {
      await manager.writeCharacteristicWithResponseForDevice(
        deviceId, chars.service, chars.control, bytesToBase64(bytes),
      );
    } else {
      await manager.writeCharacteristicWithoutResponseForDevice(
        deviceId, chars.service, chars.control, bytesToBase64(bytes),
      );
    }
  }

  /** Device Information Service firmware revision (0x180A / 0x2A26). */
  async readFirmwareVersion(): Promise<string | null> {
    if (!this.deviceId) return null;
    try {
      const manager = getBleManager();
      const device = await manager.devices([this.deviceId]).then((d) => d[0]);
      if (!device) return null;
      const services = await device.services();
      const dis = services.find((sv) => /^(0000)?180a(-|$)/i.test(sv.uuid));
      if (!dis) return null;
      const chars = await dis.characteristics();
      const fw = chars.find((c) => /^(0000)?2a26(-|$)/i.test(c.uuid));
      if (!fw) return null;
      const read = await manager.readCharacteristicForDevice(this.deviceId, dis.uuid, fw.uuid);
      if (!read.value) return null;
      const text = new TextDecoder().decode(base64ToBytes(read.value)).replace(/\0+$/, '').trim();
      return text || null;
    } catch {
      return null;
    }
  }

  onDisconnect(cb: () => void): () => void {
    const { deviceId } = this.requireChars();
    const subscription = getBleManager().onDeviceDisconnected(deviceId, () => {
      this.deviceId = null;
      this.chars = null;
      cb();
    });
    return () => subscription.remove();
  }
}
