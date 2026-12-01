import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { handleApi, OFFICE_LIMIT } from '../server/api.mjs';
import { createOfficeQueue } from '../server/convert.mjs';

const base = 'http://127.0.0.1:8787';
const env = { TEACH_PASS: 'fixture-access' };
const auth = { 'X-Teach-Code': env.TEACH_PASS };
const start = (extension, headers = {}) => new Request(`${base}/api/convert?ext=${extension}`, {
  method: 'POST', body: Uint8Array.of(42), headers: { Origin: base, ...auth, ...headers },
});

test('Office conversions are queued and their results can be retried', async () => {
  const extensions = [];
  const jobs = [];
  const office = createOfficeQueue((_bytes, extension) => {
    extensions.push(extension);
    return new Promise((resolve) => jobs.push(resolve));
  });
  const config = await handleApi(new Request(`${base}/api/config`), env, { office });
  assert.equal((await config.json()).canConvertOffice, true);
  const first = await handleApi(start('docx'), env, { office });
  const second = await handleApi(start('pptx'), env, { office });
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  const { id: firstId } = await first.json();
  const { id: secondId } = await second.json();
  const poll = (id, headers = {}) => handleApi(new Request(`${base}/api/convert/${id}`, {
    headers: { 'Sec-Fetch-Site': 'same-origin', ...auth, ...headers },
  }), env, { office });
  assert.deepEqual(extensions, ['docx']);
  assert.deepEqual(await (await poll(secondId)).json(), { status: 'pending' });
  assert.equal((await poll(firstId, { 'X-Teach-Code': 'wrong' })).status, 401);
  jobs.shift()(new TextEncoder().encode('%PDF-test'));
  await setImmediate();
  assert.deepEqual(extensions, ['docx', 'pptx']);
  const ready = await poll(firstId);
  assert.equal(ready.headers.get('content-type'), 'application/pdf');
  assert.equal(await ready.text(), '%PDF-test');
  assert.equal(await (await poll(firstId)).text(), '%PDF-test');
  jobs.shift()(new TextEncoder().encode('%PDF-slides'));
  await setImmediate();
  assert.equal(await (await poll(secondId)).text(), '%PDF-slides');
});

test('Office conversion validates origin, access, extension and upload size before queueing', async () => {
  const office = { start: () => assert.fail('unexpected conversion') };
  assert.equal((await handleApi(start('docx'), env)).status, 503);
  assert.equal((await handleApi(start('docx', { Origin: 'https://elsewhere.example' }), env, { office })).status, 403);
  assert.equal((await handleApi(start('docx', { 'X-Teach-Code': '' }), env, { office })).status, 401);
  assert.equal((await handleApi(start('pdf'), env, { office })).status, 400);
  assert.equal((await handleApi(start('docx', { 'Content-Length': OFFICE_LIMIT + 1 }), env, { office })).status, 413);
});
