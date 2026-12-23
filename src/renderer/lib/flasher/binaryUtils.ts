/** Binary helpers ported from liamcottle/rnode-flasher Utils. */

export function sleepMillis(millis: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, millis);
  });
}
