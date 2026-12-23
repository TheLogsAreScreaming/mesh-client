import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LAST_SERIAL_PORT_KEY } from '@/renderer/lib/serialPortSignature';

import { getFlasherSessionPortId, setFlasherSessionPortId } from './flasherSessionPort';

function createLocalStorageMock(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
    removeItem(key: string) {
      store.delete(key);
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
  };
}

describe('flasherSessionPort', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createLocalStorageMock());
  });

  it('persists picker port id for session reuse', () => {
    setFlasherSessionPortId('heltec-port-id');
    expect(getFlasherSessionPortId()).toBe('heltec-port-id');
    expect(localStorage.getItem(LAST_SERIAL_PORT_KEY)).toBe('heltec-port-id');
  });
});
