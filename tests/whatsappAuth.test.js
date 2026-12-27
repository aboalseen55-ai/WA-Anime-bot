import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clearWhatsAppAuth, clearHalfPairedAuth, isHalfPairedCreds, isLoggedOutDisconnect } from '../services/whatsappAuth.js';

test('401 (logged out / device removed) is treated as a logout, other codes are not', () => {
  assert.equal(isLoggedOutDisconnect(401), true);
  for (const code of [403, 405, 408, 428, 440, 500, 503, null]) assert.equal(isLoggedOutDisconnect(code), false);
});

test('clearing auth removes session files but keeps the reset marker', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-auth-'));
  await fs.writeFile(path.join(dir, 'creds.json'), '{}');
  await fs.writeFile(path.join(dir, 'pre-key-1.json'), '{}');
  await fs.mkdir(path.join(dir, 'sub'));
  await fs.writeFile(path.join(dir, '.auth-reset-token'), 'abc');
  const removed = await clearWhatsAppAuth(dir, { keep: ['.auth-reset-token'] });
  assert.equal(removed, 3);
  assert.deepEqual(await fs.readdir(dir), ['.auth-reset-token']);
  await fs.rm(dir, { recursive: true, force: true });
});

test('clearing a missing auth dir is a no-op', async () => {
  assert.equal(await clearWhatsAppAuth(path.join(os.tmpdir(), 'wa-auth-missing-' + Date.now())), 0);
});

test('a pairing code that was never used is cleared, a linked session is kept', async () => {
  assert.equal(isHalfPairedCreds({ me: { id: '962791234567@s.whatsapp.net', name: '~' } }), true);
  assert.equal(isHalfPairedCreds({ me: { id: 'x' }, account: { details: 'y' } }), false);
  assert.equal(isHalfPairedCreds({}), false);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-auth-'));
  await fs.writeFile(path.join(dir, '.auth-reset-token'), 'abc');
  await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify({ me: { id: 'x' }, account: { details: 'y' } }));
  assert.equal(await clearHalfPairedAuth(dir, { keep: ['.auth-reset-token'] }), false);
  assert.equal((await fs.readdir(dir)).length, 2);

  await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify({ me: { id: 'x', name: '~' } }));
  assert.equal(await clearHalfPairedAuth(dir, { keep: ['.auth-reset-token'] }), true);
  assert.deepEqual(await fs.readdir(dir), ['.auth-reset-token']);
  assert.equal(await clearHalfPairedAuth(dir), false);
  await fs.rm(dir, { recursive: true, force: true });
});
