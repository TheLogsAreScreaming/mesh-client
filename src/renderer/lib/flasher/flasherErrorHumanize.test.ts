import { describe, expect, it, vi } from 'vitest';

vi.mock('@/renderer/lib/i18n', () => ({
  default: {
    t: (key: string) => {
      const messages: Record<string, string> = {
        'flasher.errors.esp32SyncFailed':
          'Could not sync with the ESP32 bootloader. Unplug other serial apps, pick the correct USB port, then retry.',
        'flasher.errors.portSelectionTimedOut':
          'Serial port selection timed out. Pick a port from the list within two minutes, or retry flash to reuse the last port.',
        'flasher.errors.portSelectionCancelled': 'Serial port selection was cancelled.',
        'flasher.errors.esp32FlashStalled': 'Firmware transfer stalled with no progress.',
        'flasher.errors.esp32ChipMismatch': 'The connected chip does not match the selected board.',
        'flasher.errors.imageExceedsFlash': 'Image is larger than the flash chip.',
        'flasher.errors.flashCancelled': 'Flash cancelled.',
        'flasher.errors.generic': 'Operation failed: {{message}}',
        'flasher.errors.unknown': 'An unexpected error occurred.',
      };
      return messages[key] ?? key;
    },
  },
}));

import { humanizeFlasherError } from './flasherErrorHumanize';

describe('humanizeFlasherError', () => {
  it('maps ESP32 sync failures distinctly from serial port picker errors', () => {
    expect(humanizeFlasherError(new Error('ESP32_SYNC_FAILED'))).toContain('ESP32 bootloader');
    expect(humanizeFlasherError(new Error('FLASHER_SERIAL_PORT_SELECTION_TIMEOUT'))).toContain(
      'Serial port selection timed out',
    );
    expect(humanizeFlasherError(new Error('FLASHER_SERIAL_PORT_SELECTION_CANCELLED'))).toContain(
      'Serial port selection was cancelled',
    );
  });

  it('maps flasher hang timeout errors', () => {
    expect(humanizeFlasherError(new Error('ESP32_FLASH_STALLED'))).toContain('stalled');
    expect(humanizeFlasherError(new Error('NRF52_DFU_STALLED'))).toContain('stalled');
  });

  it('uses unknown fallback for unrecognized errors', () => {
    expect(humanizeFlasherError(new Error('SOME_GARBAGE_WIRE_TEXT'))).toContain('Operation failed');
  });

  it('maps device-firmware flash safety errors', () => {
    expect(humanizeFlasherError(new Error('ESP32_CHIP_MISMATCH'))).toContain('does not match');
    expect(humanizeFlasherError(new Error('ESP32_IMAGE_EXCEEDS_FLASH'))).toContain('larger');
    expect(humanizeFlasherError(new Error('ESP32_FLASH_CANCELLED'))).toBe('Flash cancelled.');
    expect(humanizeFlasherError(new Error('NRF52_DFU_CANCELLED'))).toBe('Flash cancelled.');
  });
});
