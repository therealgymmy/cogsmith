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
  classifyControllerAdvertisement,
  controllerNameClass,
  isZwiftServiceUuid,
  resolveZwiftCharacteristics,
  ZWIFT_SERVICE_NEW,
  ZWIFT_SERVICE_NEW_FULL,
  ZWIFT_SERVICE_OLD,
} from './zwift';
import { track } from './telemetryRuntime';
import type { ControllerTransport } from './controllerCore';
import type { FoundDevice } from './trainerCore';

interface ResolvedChars {
  service: string;
  measurement: string;
  control: string;
  response: string;
  controlWritableWithResponse: boolean;
}

interface ScanDiag {
  zwiftSeen: number;
  accepted: number;
  rejectedRight: number;
  connectedRetrieved: number;
  nameClass: string;
  advDeviceCode: number | null;
  hasZwiftService: boolean;
  acceptReason: string;
}

export class BleControllerTransport implements ControllerTransport {
  private deviceId: string | null = null;
  private chars: ResolvedChars | null = null;
  private diag: ScanDiag | null = null;

  async scan(
    onDevice: (device: FoundDevice) => void,
    onError?: (error: Error) => void,
  ): Promise<void> {
    await waitForBluetoothPoweredOn();
    const manager = getBleManager();
    const seen = new Set<string>();
    const diagSeen = new Set<string>();
    const diag: ScanDiag = {
      zwiftSeen: 0, accepted: 0, rejectedRight: 0, connectedRetrieved: 0,
      nameClass: 'none', advDeviceCode: null, hasZwiftService: false,
      acceptReason: 'none',
    };
    this.diag = diag;
    const emit = (device: Device, name: string) => {
      if (seen.has(device.id)) return;
      seen.add(device.id);
      diag.accepted += 1;
      onDevice({
        id: device.id,
        name: name || 'Zwift Ride controller',
        rssi: device.rssi ?? null,
      });
    };

    // A controller another app on this phone (Zwift / Companion) is
    // holding does not advertise, so no scan can see it — but iOS shares
    // the peripheral connection across apps, and CoreBluetooth can
    // retrieve system-connected peripherals by service. Surface those
    // first (Dec 27, 2026: Zwift shifting worked while Cogsmith scans
    // found 0; the trainer was free, the controllers were not).
    try {
      const connected = await manager.connectedDevices([
        ZWIFT_SERVICE_NEW_FULL, ZWIFT_SERVICE_OLD, ZWIFT_SERVICE_NEW,
      ]);
      for (const device of connected) {
        const name = device.name ?? device.localName ?? '';
        if (name && controllerNameClass(name) === 'other') continue;
        diag.connectedRetrieved += 1;
        diag.nameClass = controllerNameClass(name);
        diag.acceptReason = 'system-connected';
        emit(device, name);
      }
    } catch {
      // Retrieval is best-effort; the unfiltered scan below still runs.
    }

    // Unfiltered scan (Dec 27, 2026): the old service-UUID filter meant
    // an advertisement hiding FC82 / renamed "Zwift Ride DI" / with a
    // renumbered manufacturer code never reached the callback at all.
    // classifyControllerAdvertisement is now the only gate.
    // allowDuplicates: a first packet may lack name/manufacturer data
    // that a later scan-response packet carries; dedupe is ours.
    await manager.startDeviceScan(
      null,
      { allowDuplicates: true },
      (error, device) => {
        if (error) {
          onError?.(bluetoothScanError(error));
          return;
        }
        if (!device || seen.has(device.id)) return;
        const name = device.name ?? device.localName ?? '';
        const verdict = classifyControllerAdvertisement({
          name,
          manufacturerData: device.manufacturerData
            ? base64ToBytes(device.manufacturerData)
            : null,
          serviceUUIDs: device.serviceUUIDs,
        });
        const zwiftish =
          verdict.nameClass !== 'other' && verdict.nameClass !== 'none'
          || verdict.manufacturerId === 0x094a
          || verdict.hasZwiftService;
        if (zwiftish && !diagSeen.has(device.id)) {
          diagSeen.add(device.id);
          diag.zwiftSeen += 1;
          diag.nameClass = verdict.nameClass;
          diag.advDeviceCode = verdict.advDeviceCode;
          diag.hasZwiftService = verdict.hasZwiftService;
          if (verdict.reason === 'ride-right') diag.rejectedRight += 1;
        }
        if (!verdict.accept) return;
        diag.acceptReason = verdict.reason;
        emit(device, name);
      },
    );
  }

  stopScan(): void {
    void getBleManager().stopDeviceScan().catch(() => undefined);
    const diag = this.diag;
    this.diag = null;
    if (!diag) return;
    // Counts + advertisement shape only; never a device name or id.
    // This is the evidence that distinguishes "Zwift is holding it"
    // (connectedRetrieved / zwiftSeen 0) from "advertisement changed"
    // (nameClass ride-di, renumbered advDeviceCode, service hidden).
    track({
      type: 'ble.scan_diag',
      action: 'controller',
      props: {
        zwiftSeen: diag.zwiftSeen,
        accepted: diag.accepted,
        rejectedRight: diag.rejectedRight,
        connectedRetrieved: diag.connectedRetrieved,
        nameClass: diag.nameClass,
        advDeviceCode: diag.advDeviceCode ?? -1,
        hasZwiftService: diag.hasZwiftService,
        acceptReason: diag.acceptReason,
      },
    });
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

  private async findCharacteristic(serviceShort: string, charShort: string) {
    if (!this.deviceId) return null;
    const manager = getBleManager();
    const device = await manager.devices([this.deviceId]).then((d) => d[0]);
    if (!device) return null;
    const services = await device.services();
    const svc = services.find((sv) => new RegExp(`^(0000)?${serviceShort}(-|$)`, 'i').test(sv.uuid));
    if (!svc) return null;
    const chars = await svc.characteristics();
    const chr = chars.find((c) => new RegExp(`^(0000)?${charShort}(-|$)`, 'i').test(c.uuid));
    return chr ? { service: svc.uuid, characteristic: chr.uuid, notifiable: chr.isNotifiable } : null;
  }

  /** Battery Service 0x180F / Battery Level 0x2A19 (uint8 %). */
  async readBatteryLevel(): Promise<number | null> {
    try {
      const found = await this.findCharacteristic('180f', '2a19');
      if (!found || !this.deviceId) return null;
      const read = await getBleManager().readCharacteristicForDevice(
        this.deviceId, found.service, found.characteristic);
      if (!read.value) return null;
      const level = base64ToBytes(read.value)[0];
      return level == null || level > 100 ? null : level;
    } catch {
      return null;
    }
  }

  async subscribeBatteryLevel(cb: (level: number) => void): Promise<() => void> {
    const found = await this.findCharacteristic('180f', '2a19').catch(() => null);
    if (!found?.notifiable || !this.deviceId) return () => {};
    const subscription = getBleManager().monitorCharacteristicForDevice(
      this.deviceId, found.service, found.characteristic,
      (error, characteristic) => {
        if (error || !characteristic?.value) return;
        const level = base64ToBytes(characteristic.value)[0];
        if (level != null && level <= 100) cb(level);
      },
    );
    return () => subscription.remove();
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
