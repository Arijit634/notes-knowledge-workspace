import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { heartbeat, inWindow } from './keepalive.mjs';
const stamp = (time) => Date.parse(`2026-11-17T${time}:00+05:30`);
test('IST boundaries and exact daily schedule', () => {
  for (const time of ['00:00', '08:40']) assert.equal(inWindow(stamp(time)), false);
  for (const time of ['08:50', '09:00', '23:50']) assert.equal(inWindow(stamp(time)), true);
  assert.equal(inWindow(stamp('09:00') + 1), true);
  let count = 0;
  for (let minute = 0; minute < 1440; minute++) {
    if (inWindow(stamp('00:00') + minute * 60_000)) count++;
  }
  assert.equal(count, 91);
});
test('one credential-free bounded status fetch and no body retention', async () => {
  const time = stamp('09:00'); let calls = 0; let cancelled = 0;
  const result = await heartbeat({ scheduledTime: time }, { ENABLED: 'true' }, async (url, options) => {
    calls++;
    assert.equal(url, 'https://nkw-arijit634.mytunnel.org/_preview/live?monitor=availability');
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit'); assert.deepEqual(options.headers, { Accept: 'application/json', 'Cache-Control': 'no-cache' });
    assert.equal(options.body, undefined); assert.ok(options.signal instanceof AbortSignal);
    return { status: 200, headers: new Headers({ 'Content-Type': 'application/json' }), body: { cancel: async () => { cancelled++; } } };
  }, time);
  assert.equal(result, 'checked'); assert.equal(calls, 1); assert.equal(cancelled, 1);
});
test('disabled, delayed, future or outside-window events make no network request', async () => {
  const fail = () => { throw new Error('unexpected network'); }; const time = stamp('09:00');
  assert.equal(await heartbeat({ scheduledTime: time }, {}, fail, time), 'skipped');
  assert.equal(await heartbeat({ scheduledTime: time }, { ENABLED: 'true' }, fail, time + 120_001), 'skipped');
  assert.equal(await heartbeat({ scheduledTime: time }, { ENABLED: 'true' }, fail, time - 1), 'skipped');
  assert.equal(await heartbeat({ scheduledTime: stamp('00:00') }, { ENABLED: 'true' }, fail, stamp('00:00')), 'skipped');
});
test('redirect and error responses never become successful checks', async () => {
  const time = stamp('09:00');
  for (const status of [301, 302, 401, 500, 503]) {
    let cancelled = false;
    await assert.rejects(heartbeat({ scheduledTime: time }, { ENABLED: 'true' }, async () => ({
      status, body: { cancel: async () => { cancelled = true; } },
    }), time), /preview_liveness_unavailable/);
    assert.equal(cancelled, true);
  }
});
test('worker has no public trigger and no retry loop or payload diagnostics', async () => {
  assert.equal(worker.fetch().status, 404);
});

test('scheduled failure diagnostics use bounded response categories without private values', async () => {
  const originalFetch = globalThis.fetch, originalWarn = console.warn;
  const messages = []; let calls = 0;
  try {
    console.warn = message => messages.push(JSON.parse(message));
    globalThis.fetch = async () => {
      calls++;
      return { status: 503, headers: new Headers({ 'Content-Type': 'text/html', 'CF-Cache-Status': 'HIT', 'Set-Cookie': 'private-value' }), body: { cancel: async () => {} } };
    };
    // Exercise the actual window guard with a fixed, in-window clock.
    const originalNow = Date.now;
    try {
      Date.now = () => stamp('09:00');
      await worker.scheduled({ scheduledTime: stamp('09:00') }, { ENABLED: 'true' });
    } finally { Date.now = originalNow; }
    assert.equal(calls, 1);
    assert.deepEqual(messages, [{ event: 'preview_liveness_unavailable', kind: 'response', status: 503, content: 'html', cache: 'HIT' }]);
    assert.equal(JSON.stringify(messages).includes('private-value'), false);
  } finally { globalThis.fetch = originalFetch; console.warn = originalWarn; }
});

test('transport diagnostics never expose an arbitrary error message or retry', async () => {
  const originalFetch = globalThis.fetch, originalWarn = console.warn, originalNow = Date.now;
  const messages = []; let calls = 0;
  try {
    Date.now = () => stamp('09:00');
    console.warn = message => messages.push(JSON.parse(message));
    globalThis.fetch = async () => { calls++; throw new Error('private-provider-diagnostic'); };
    await worker.scheduled({ scheduledTime: stamp('09:00') }, { ENABLED: 'true' });
    assert.equal(calls, 1);
    assert.deepEqual(messages, [{ event: 'preview_liveness_unavailable', kind: 'transport', status: 0, content: 'unknown', cache: 'unknown' }]);
  } finally { globalThis.fetch = originalFetch; console.warn = originalWarn; Date.now = originalNow; }
});

test('200 hosting HTML or a missing content type never proves application liveness', async () => {
  const time = stamp('09:00');
  for (const type of ['text/html; charset=utf-8', 'application/problem+json', '']) {
    let cancelled = false;
    await assert.rejects(heartbeat({ scheduledTime: time }, { ENABLED: 'true' }, async () => ({
      status: 200, headers: new Headers(type ? { 'Content-Type': type } : {}),
      body: { cancel: async () => { cancelled = true; } },
    }), time), /preview_liveness_unavailable/);
    assert.equal(cancelled, true);
  }
  assert.equal(await heartbeat({ scheduledTime: time }, { ENABLED: 'true' }, async () => ({
    status: 200, headers: new Headers({ 'Content-Type': 'application/vnd.spring-boot.actuator.v3+json; charset=UTF-8' }), body: null,
  }), time), 'checked');
});

test('real cron timestamps with seconds and milliseconds use the scheduled IST minute', async () => {
  const observed = Date.parse('2026-11-17T09:30:55.714Z');
  assert.equal(inWindow(observed), true);
  let calls = 0;
  assert.equal(await heartbeat({ scheduledTime: observed }, { ENABLED: 'true' }, async () => {
    calls++;
    return { status: 200, headers: new Headers({ 'Content-Type': 'application/json' }), body: null };
  }, observed + 654), 'checked');
  assert.equal(calls, 1);
  for (const time of ['08:50', '09:00', '23:50']) {
    assert.equal(inWindow(stamp(time) + 59_999), true);
  }
  for (const time of ['00:00', '08:40', '08:51', '09:01', '23:51', '23:59']) {
    assert.equal(inWindow(stamp(time) + 55_714), false);
  }
  const fail = () => { throw new Error('unexpected network'); };
  assert.equal(await heartbeat({ scheduledTime: observed }, { ENABLED: 'true' }, fail, observed + 120_001), 'skipped');
  assert.equal(await heartbeat({ scheduledTime: observed }, { ENABLED: 'true' }, fail, observed - 1), 'skipped');
});
