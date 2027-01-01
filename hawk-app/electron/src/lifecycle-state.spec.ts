import { describe, expect, it } from 'vitest';
import { LifecycleStateStore } from './lifecycle-state';

describe('LifecycleStateStore', () => {
  it('rejects stale ready and failure callbacks after a restart', () => {
    const store = new LifecycleStateStore();
    const old = store.begin('/old');
    const next = store.begin('/new');
    expect(store.ready(old, { address: 'old', admin_token: 'old' })).toBe(false);
    expect(store.fail(old, 'old exited')).toBe(false);
    expect(store.ready(next, { address: 'new', admin_token: 'new' })).toBe(true);
    expect(store.snapshot().connection?.address).toBe('new');
  });

  it('invalidates callbacks when stopping before a daemon exit event', () => {
    const store = new LifecycleStateStore();
    const generation = store.begin('/library');
    store.stop();
    expect(store.fail(generation, 'unexpected exit')).toBe(false);
    expect(store.snapshot().phase).toBe('stopping');
  });

  it('keeps an update exit from replacing the active connection', () => {
    const store = new LifecycleStateStore();
    const generation = store.begin('/library');
    store.ready(generation, { address: 'http://127.0.0.1:27371', admin_token: 'token' });
    const updateGeneration = store.update();
    expect(store.fail(generation, 'exited during update')).toBe(false);
    expect(store.ready(updateGeneration, { address: 'http://127.0.0.1:27372', admin_token: 'new' })).toBe(true);
    expect(store.snapshot().connection?.address).toContain('27372');
  });

  it('records startup timeout only for the current generation', () => {
    const store = new LifecycleStateStore();
    const generation = store.begin('/library');
    expect(store.fail(generation, 'startup timeout')).toBe(true);
    expect(store.ready(generation, { address: 'delayed', admin_token: 'token' })).toBe(false);
    expect(store.fail(generation, 'stale error')).toBe(false);
    expect(store.snapshot()).toMatchObject({ phase: 'failed', error: 'startup timeout' });
  });
});
