import { beforeEach, describe, expect, it, vi } from 'vitest';

const { readFlashMock, readFlashIdMock, transportReadMock } = vi.hoisted(() => ({
  readFlashMock: vi.fn(),
  readFlashIdMock: vi.fn(() => Promise.resolve(0x164020)),
  transportReadMock: vi.fn<(timeout: number) => Promise<Uint8Array>>(),
}));

const chipState = vi.hoisted(() => ({ name: 'ESP32' }));

const { writeFlashMock } = vi.hoisted(() => ({
  writeFlashMock: vi.fn(
    (opts: {
      fileArray: { address: number; data: Uint8Array }[];
      calculateMD5Hash?: (image: Uint8Array) => string;
      reportProgress?: (fileIndex: number, written: number, total: number) => void;
    }) => {
      capturedWriteFlashOpts = opts;
      opts.reportProgress?.(0, 4, 4);
      return Promise.resolve();
    },
  ),
}));

let capturedWriteFlashOpts: {
  fileArray: { address: number; data: Uint8Array }[];
  calculateMD5Hash?: (image: Uint8Array) => string;
  reportProgress?: (fileIndex: number, written: number, total: number) => void;
} | null = null;

vi.mock('@/renderer/lib/connection', () => ({
  closeSerialPortIfOpen: vi.fn(() => Promise.resolve()),
}));

vi.mock('./esp32BootloaderEntry', () => ({
  forceEsp32DownloadMode: vi.fn(() => Promise.resolve()),
}));

vi.mock('esptool-js', () => ({
  Transport: vi.fn(function Transport() {
    return {
      setDTR: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      read: transportReadMock,
    };
  }),
  ESPLoader: vi.fn(function ESPLoader() {
    return {
      chip: { CHIP_NAME: chipState.name },
      main: () => Promise.resolve(),
      writeFlash: writeFlashMock,
      readFlash: readFlashMock,
      readFlashId: readFlashIdMock,
      DETECTED_FLASH_SIZES: { 0x14: '1MB', 0x16: '4MB', 0x18: '16MB' },
      flashSizeBytes: (size: string) => {
        const mb = Number.parseInt(size, 10);
        return Number.isFinite(mb) ? mb * 1024 * 1024 : -1;
      },
    };
  }),
}));

import { closeSerialPortIfOpen } from '@/renderer/lib/connection';

import { flashEsp32Images } from './esp32Flasher';

describe('esp32Flasher stall timeout contract', () => {
  it('uses a 60s stall watchdog constant', async () => {
    const source = await import('./esp32Flasher?raw');
    expect(source.default).toContain('ESP32_FLASH_STALLED');
    expect(source.default).toContain('60_000');
    expect(source.default).toContain('hasSeenProgress');
  });

  it('bounds transport.disconnect before falling back to closeSerialPortIfOpen', async () => {
    const source = await import('./esp32Flasher?raw');
    expect(source.default).toContain('ESP32_DISCONNECT_TIMEOUT_MS');
    expect(source.default).toContain('3_000');
    expect(source.default).toMatch(
      /Promise\.race\(\[\s*transport\.disconnect\(\),\s*sleepMillis\(ESP32_DISCONNECT_TIMEOUT_MS\)/,
    );
  });
});

describe('flashEsp32Images (device firmware path)', () => {
  const image = { address: 0, data: new Uint8Array(0x30000).fill(1) };
  const baseOptions = {
    flashSize: 'keep' as const,
    flashMode: 'keep' as const,
    flashFreq: 'keep' as const,
  };

  beforeEach(() => {
    writeFlashMock.mockClear();
    capturedWriteFlashOpts = null;
    chipState.name = 'ESP32-S3';
    readFlashIdMock.mockReset();
    readFlashIdMock.mockResolvedValue(0x174020); // 8 MB JEDEC size byte (0x17)
    vi.mocked(closeSerialPortIfOpen).mockClear();
  });

  it('writes when the connected chip matches', async () => {
    await flashEsp32Images({} as SerialPort, [{ address: 0, data: new Uint8Array(4) }], {
      ...baseOptions,
      expectedChipName: 'ESP32-S3',
    });
    expect(writeFlashMock).toHaveBeenCalledOnce();
  });

  it('sends the exact bytes to the exact address, with an MD5 callback for verification', async () => {
    const data = new Uint8Array([0x00, 0x80, 0xff, 0x01]);
    await flashEsp32Images({} as SerialPort, [{ address: 0x10000, data }], baseOptions);

    expect(capturedWriteFlashOpts?.fileArray).toEqual([{ address: 0x10000, data }]);
    // Known MD5 of the bytes de ad be ef.
    expect(
      capturedWriteFlashOpts?.calculateMD5Hash?.(new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
    ).toBe('2f249230a8e7c2bf6005ccd2679259ec');
  });

  it('refuses to write when the connected chip differs (nothing is sent)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    chipState.name = 'ESP32';
    await expect(
      flashEsp32Images({} as SerialPort, [image], { ...baseOptions, expectedChipName: 'ESP32-S3' }),
    ).rejects.toThrow('ESP32_CHIP_MISMATCH');
    expect(writeFlashMock).not.toHaveBeenCalled();
    expect(closeSerialPortIfOpen).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('refuses an image that does not fit the detected flash', async () => {
    readFlashIdMock.mockResolvedValue(0x164020); // 4 MB
    await expect(
      flashEsp32Images(
        {} as SerialPort,
        [{ address: 0, data: new Uint8Array(4 * 1024 * 1024 + 1) }],
        { ...baseOptions, expectedChipName: 'ESP32-S3' },
      ),
    ).rejects.toThrow('ESP32_IMAGE_EXCEEDS_FLASH');
    expect(writeFlashMock).not.toHaveBeenCalled();
  });

  it('passes through header-preserving flash params', async () => {
    let captured: Record<string, unknown> = {};
    writeFlashMock.mockImplementationOnce((opts) => {
      captured = opts;
      opts.reportProgress?.(0, 0x30000, 0x30000);
      return Promise.resolve();
    });
    await flashEsp32Images({} as SerialPort, [image], baseOptions);
    expect(captured).toMatchObject({ flashSize: 'keep', flashMode: 'keep', flashFreq: 'keep' });
  });

  it('does nothing when already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      flashEsp32Images({} as SerialPort, [image], { ...baseOptions, signal: controller.signal }),
    ).rejects.toThrow('ESP32_FLASH_CANCELLED');
    expect(writeFlashMock).not.toHaveBeenCalled();
  });

  it('closes the port and reports cancellation when aborted mid-write', async () => {
    const controller = new AbortController();
    writeFlashMock.mockImplementationOnce(() => {
      queueMicrotask(() => {
        controller.abort();
      });
      return new Promise<void>(() => {});
    });
    await expect(
      flashEsp32Images({} as SerialPort, [image], { ...baseOptions, signal: controller.signal }),
    ).rejects.toThrow('ESP32_FLASH_CANCELLED');
    expect(closeSerialPortIfOpen).toHaveBeenCalled();
  });
});
