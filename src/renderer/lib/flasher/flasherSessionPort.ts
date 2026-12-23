import { setRendererStorageItem } from '@/renderer/lib/rendererStorage';
import { LAST_SERIAL_PORT_KEY } from '@/renderer/lib/serialPortSignature';

const FLASHER_LAST_PORT_KEY = 'mesh-client:flasherLastSerialPortId';

let sessionPortId: string | null = null;
/** Web Serial handle from the last flash picker / requestPort (object identity, not portId). */
let sessionSerialPort: SerialPort | null = null;

export function setFlasherSessionPortId(portId: string): void {
  sessionPortId = portId;
  try {
    setRendererStorageItem(FLASHER_LAST_PORT_KEY, portId);
    setRendererStorageItem(LAST_SERIAL_PORT_KEY, portId);
  } catch {
    // catch-no-log-ok localStorage quota or private mode — session still holds portId
  }
}

export function getFlasherSessionPortId(): string | null {
  if (sessionPortId) {
    return sessionPortId;
  }
  try {
    return localStorage.getItem(FLASHER_LAST_PORT_KEY);
  } catch {
    // catch-no-log-ok localStorage read failure
    return null;
  }
}

export function setFlasherSessionSerialPort(port: SerialPort | null): void {
  sessionSerialPort = port;
}

export function getFlasherSessionSerialPort(): SerialPort | null {
  return sessionSerialPort;
}
