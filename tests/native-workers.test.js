import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import express from 'express';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { openDatabase } from '../server/database.js';
import { createAuth } from '../server/auth.js';
import { createPoppyOps } from '../server/poppy-ops.js';
import { createNativeWorkers } from '../server/native-workers.js';

const rpId = 'poppy-property-ops.vercel.app';
const nativeOrigin = 'android:apk-key-hash:Af2IsvPPD0KUKMtwOylH4iRo17Y4PAl-ExDvofylN38';
const hash = data => createHash('sha256').update(data).digest();

test('an office provisions a username and only the signed native passkey can enroll and sign in', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  const env = { NODE_ENV: 'production', POPPY_OFFICE_EMAIL: 'office@poppy.test', POPPY_SETUP_TOKEN: 'a'.repeat(48) };
  let server;
  try {
    const auth = await createAuth(db, env);
    await createPoppyOps(db, auth);
    const app = express();
    app.use(express.json());
    app.use('/auth', auth.router);
    app.use('/native', await createNativeWorkers(db, auth, env, {}));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));

    async function post(path, body, cookie) {
      const res = await fetch('http://127.0.0.1:' + server.address().port + path, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(cookie && { cookie }) },
        body: JSON.stringify(body)
      });
      return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
    }

    const office = await post('/auth/setup', {
      email: env.POPPY_OFFICE_EMAIL, handle: 'officepoppy', password: 'poppy-test-password-123', setupToken: env.POPPY_SETUP_TOKEN
    });
    assert.equal(office.status, 200);
    const request = { handle: 'plumber1', role: 'Plumbing', slot: 'primary' };
    assert.equal((await post('/native', request)).status, 401);
    const invite = await post('/native', request, office.cookie);
    assert.equal(invite.status, 201);
    const enrollment = { handle: request.handle, setupCode: invite.data.setupCode };
    const first = await post('/native/options', enrollment);
    assert.equal(first.status, 200);
    assert.equal(first.data.options.rp.id, rpId);
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const cose = isoCBOR.encode(new Map([
      [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]
    ]));
    const rawId = randomBytes(32);
    const id = rawId.toString('base64url');
    const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin }));
    const authData = (flags, counter) => {
      const bytes = Buffer.alloc(5);
      bytes[0] = flags;
      bytes.writeUInt32BE(counter, 1);
      return Buffer.concat([hash(rpId), bytes]);
    };
    const registrationData = Buffer.concat([authData(0x45, 0), Buffer.alloc(16), Buffer.from([0, rawId.length]), rawId, cose]);
    const attestationObject = Buffer.from(isoCBOR.encode(new Map([
      ['fmt', 'none'], ['attStmt', new Map()], ['authData', registrationData]
    ]))).toString('base64url');
    const registration = origin => ({
      ...enrollment, ticket: first.data.ticket,
      credential: {
        id, rawId: id, type: 'public-key',
        response: {
          clientDataJSON: clientData('webauthn.create', first.data.options.challenge, origin).toString('base64url'),
          attestationObject
        }
      }
    });
    assert.equal((await post('/native/verify', registration('https://' + rpId))).status, 401);
    const registered = await post('/native/verify', registration(nativeOrigin));
    assert.equal(registered.status, 200);
    assert.ok(registered.cookie);
    assert.equal((await post('/native/options', enrollment)).status, 401);
    assert.equal((await post('/native', { ...request, handle: 'anotherworker' }, registered.cookie)).status, 403);

    const next = await post('/native/options', { handle: request.handle });
    const assertionData = authData(0x05, 1);
    const loginData = clientData('webauthn.get', next.data.options.challenge, nativeOrigin);
    const authenticate = {
      handle: request.handle, ticket: next.data.ticket,
      credential: {
        id, rawId: id, type: 'public-key',
        response: {
          clientDataJSON: loginData.toString('base64url'),
          authenticatorData: assertionData.toString('base64url'),
          signature: sign('sha256', Buffer.concat([assertionData, hash(loginData)]), privateKey).toString('base64url')
        }
      }
    };
    assert.equal((await post('/native/verify', authenticate)).data.user.handle, request.handle);
    assert.equal((await post('/native/verify', authenticate)).status, 401);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    db.close();
  }
});
