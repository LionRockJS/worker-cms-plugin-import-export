import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const script = readFileSync(new URL('../views/assets/contact-import-auto.js', import.meta.url), 'utf8');

it('continues immediately and honors Pause during navigation for this import only', () => {
  const state = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => state.get(key),
    setItem: (key: string, value: string) => state.set(key, value),
    removeItem: (key: string) => state.delete(key),
  };
  const submitted = vi.fn();
  function progress(id: string, storage: unknown = sessionStorage) {
    const pause = new EventTarget();
    const form = Object.assign(new EventTarget(), {
      dataset: {}, isConnected: true,
      querySelector: (selector: string) => selector.includes('pause') ? pause
        : selector.includes('import_id') ? { value: id } : new EventTarget(),
      requestSubmit() {
        form.dispatchEvent(new Event('submit'));
        submitted(id);
      },
    });
    const tasks: Array<() => void> = [];
    runInNewContext(script, {
      document: { querySelector: () => form }, window: new EventTarget(), sessionStorage: storage,
      setTimeout(fn: () => void, delay: number) {
        expect(delay).toBe(0);
        tasks.push(fn);
      },
    });
    tasks.forEach(task => task());
    return pause;
  }

  progress('first').dispatchEvent(new Event('click'));
  progress('second');
  progress('first');
  expect(submitted.mock.calls).toEqual([['first'], ['second']]);
  progress('first');
  progress('manual', { getItem() { throw Error('Storage disabled'); } });
  expect(submitted.mock.calls).toEqual([['first'], ['second'], ['first']]);
});
