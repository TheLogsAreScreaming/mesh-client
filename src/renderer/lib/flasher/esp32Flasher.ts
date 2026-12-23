import type { FlashFreqValues, FlashModeValues, FlashSizeValues } from 'esptool-js';
import { ESPLoader, Transport } from 'esptool-js';

import { closeSerialPortIfOpen } from '@/renderer/lib/connection';

import { sleepMillis } from './binaryUtils';
import { forceEsp32DownloadMode } from './esp32BootloaderEntry';
import { md5HexBytes } from './md5';
import type { FlashProgressCallback } from './types';

const ESP32_FLASH_BAUD = 921600;
/** Abort hung esptool sync (UI otherwise stays at 0% indefinitely). */
const ESP32_SYNC_TIMEOUT_MS = 45_000;
const ESP32_SYNC_MAX_ATTEMPTS = 3;
/** Abort writeFlash when no bytes progress (USB drop mid-transfer). */
const ESP32_FLASH_STALL_TIMEOUT_MS = 60_000;
/** Bound transport.disconnect so a stuck serial write cannot block cancel/stall cleanup. */
const ESP32_DISCONNECT_TIMEOUT_MS = 3_000;
/** Reject instant "success" when almost no firmware bytes were written. */
const MIN_FLASH_BYTES_WRITTEN = 8192;

function createEsploader(transport: Transport): ESPLoader {
  return new ESPLoader({
    transport,
    baudrate: ESP32_FLASH_BAUD,
    debugLogging: false,
    enableTracing: false,
    terminal: {
      clean() {
        // catch-no-log-ok esptool-js terminal interface requires clean()
      },
      writeLine(data: string) {
        console.debug('[esptool]', data);
      },
      write(data: string) {
        console.debug('[esptool]', data);
      },
    },
  });
}

async function runEsp32MainWithTimeout(
  esploader: ESPLoader,
  serialPort: SerialPort,
): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      esploader.main(),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error('ESP32_SYNC_TIMEOUT'));
        }, ESP32_SYNC_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    await closeSerialPortIfOpen(serialPort);
    const message = e instanceof Error ? e.message : String(e);
    if (message === 'ESP32_SYNC_TIMEOUT' || message === 'Failed to connect with the device') {
      throw new Error('ESP32_SYNC_FAILED');
    }
    throw e;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

async function connectEsp32Bootloader(
  serialPort: SerialPort,
  progressCallback?: FlashProgressCallback,
): Promise<{ esploader: ESPLoader; transport: Transport }> {
  await closeSerialPortIfOpen(serialPort);

  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= ESP32_SYNC_MAX_ATTEMPTS; attempt++) {
    await forceEsp32DownloadMode(serialPort, attempt > 1);
    const transport = new Transport(serialPort, true);
    const esploader = createEsploader(transport);
    progressCallback?.(0);

    try {
      await runEsp32MainWithTimeout(esploader, serialPort);
      return { esploader, transport };
    } catch (e) {
      // catch-no-log-ok sync retries collect lastError; failure thrown after loop
      lastError = e instanceof Error ? e : new Error(String(e));
      if (lastError.message !== 'ESP32_SYNC_FAILED' || attempt >= ESP32_SYNC_MAX_ATTEMPTS) {
        break;
      }
    }
  }

  throw lastError ?? new Error('ESP32_SYNC_FAILED');
}

export interface Esp32FlashImage {
  address: number;
  data: Uint8Array;
}

export interface Esp32FlashImagesOptions {
  flashSize: FlashSizeValues;
  /** Defaults to `dio`. Use `keep` to preserve the image header. */
  flashMode?: FlashModeValues;
  /** Defaults to `80m`. Use `keep` to preserve the image header. */
  flashFreq?: FlashFreqValues;
  progressCallback?: FlashProgressCallback;
  /** Cancellation closes the serial port; rejects with `ESP32_FLASH_CANCELLED`. */
  signal?: AbortSignal;
  /**
   * Fail closed: when set, the connected chip must report exactly this `CHIP_NAME`
   * (e.g. `ESP32-S3`) before any byte is written; otherwise `ESP32_CHIP_MISMATCH`.
   */
  expectedChipName?: string;
}

function esp32ImagesEndBytes(images: readonly Esp32FlashImage[]): number {
  return images.reduce((max, image) => Math.max(max, image.address + image.data.byteLength), 0);
}

/** Disconnect the esptool Transport first; fall back to closing the SerialPort if needed. */
async function disconnectEsp32Transport(
  transport: Transport,
  serialPort: SerialPort,
): Promise<void> {
  try {
    // Do not await disconnect forever — a mid-write hang would block abort/stall cleanup.
    await Promise.race([transport.disconnect(), sleepMillis(ESP32_DISCONNECT_TIMEOUT_MS)]);
  } catch {
    // catch-no-log-ok port may already be closed
  }
  await closeSerialPortIfOpen(serialPort);
}

/**
 * Write already-extracted Meshtastic / MeshCore images at explicit flash addresses, with
 * progress, MD5 verify, a stall watchdog and a min-bytes sanity check.
 */
export async function flashEsp32Images(
  serialPort: SerialPort,
  filesToFlash: readonly Esp32FlashImage[],
  options: Esp32FlashImagesOptions,
): Promise<void> {
  const {
    flashSize,
    flashMode = 'dio',
    flashFreq = '80m',
    progressCallback,
    signal,
    expectedChipName,
  } = options;
  if (signal?.aborted) throw new Error('ESP32_FLASH_CANCELLED');

  const totalFirmwareBytes = filesToFlash.reduce((sum, file) => sum + file.data.byteLength, 0);
  let maxBytesWritten = 0;

  const { esploader, transport } = await connectEsp32Bootloader(serialPort, progressCallback);

  const chipName =
    (esploader as { chip?: { CHIP_NAME?: string } }).chip?.CHIP_NAME ??
    (esploader as { chipName?: string }).chipName ??
    '';
  if (!chipName) {
    throw new Error('ESP32_SYNC_FAILED');
  }
  if (expectedChipName && chipName !== expectedChipName) {
    console.warn('[esp32Flasher] chip mismatch — refusing to write', {
      chipName,
      expectedChipName,
    });
    await disconnectEsp32Transport(transport, serialPort);
    throw new Error('ESP32_CHIP_MISMATCH');
  }
  if (expectedChipName) {
    // Never write an image that cannot fit the detected flash (JEDEC size byte); unknown sizes
    // fall back to the catalog bound the caller already validated.
    const sizeId = ((await esploader.readFlashId()) >> 16) & 0xff;
    const detected = (esploader.DETECTED_FLASH_SIZES as Record<number, string | undefined>)[sizeId];
    if (detected) {
      const detectedBytes = esploader.flashSizeBytes(detected as FlashSizeValues);
      if (Number.isFinite(detectedBytes) && esp32ImagesEndBytes(filesToFlash) > detectedBytes) {
        await disconnectEsp32Transport(transport, serialPort);
        throw new Error('ESP32_IMAGE_EXCEEDS_FLASH');
      }
    }
  }
  if (signal?.aborted) {
    await disconnectEsp32Transport(transport, serialPort);
    throw new Error('ESP32_FLASH_CANCELLED');
  }

  let lastProgressAt = Date.now();
  let hasSeenProgress = false;
  let stallInterval: ReturnType<typeof setInterval> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    await Promise.race([
      esploader.writeFlash({
        fileArray: filesToFlash.map((file) => ({ address: file.address, data: file.data })),
        flashSize,
        flashMode,
        flashFreq,
        eraseAll: false,
        compress: true,
        calculateMD5Hash: (image: Uint8Array) => md5HexBytes(image),
        reportProgress: (_fileIndex: number, written: number, total: number) => {
          hasSeenProgress = true;
          lastProgressAt = Date.now();
          maxBytesWritten = Math.max(maxBytesWritten, written);
          progressCallback?.(Math.floor((written / total) * 100));
        },
      }),
      new Promise<never>((_, reject) => {
        stallInterval = setInterval(() => {
          if (!hasSeenProgress) {
            return;
          }
          if (Date.now() - lastProgressAt >= ESP32_FLASH_STALL_TIMEOUT_MS) {
            console.warn('[esp32Flasher] writeFlash stalled — disconnecting');
            void disconnectEsp32Transport(transport, serialPort).then(
              () => {
                reject(new Error('ESP32_FLASH_STALLED'));
              },
              () => {
                reject(new Error('ESP32_FLASH_STALLED'));
              },
            );
          }
        }, 2000);
      }),
      new Promise<never>((_, reject) => {
        if (!signal) return;
        onAbort = () => {
          void disconnectEsp32Transport(transport, serialPort).then(
            () => {
              reject(new Error('ESP32_FLASH_CANCELLED'));
            },
            () => {
              reject(new Error('ESP32_FLASH_CANCELLED'));
            },
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (stallInterval) {
      clearInterval(stallInterval);
    }
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  if (totalFirmwareBytes >= MIN_FLASH_BYTES_WRITTEN && maxBytesWritten < MIN_FLASH_BYTES_WRITTEN) {
    throw new Error('FLASH_TRANSFER_TOO_SMALL');
  }

  // DTR pulse reboot after writeFlash, then close port cleanly.
  await transport.setDTR(false);
  await sleepMillis(100);
  await transport.setDTR(true);
  await sleepMillis(1500);

  await disconnectEsp32Transport(transport, serialPort);
}
