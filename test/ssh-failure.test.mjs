import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SSH_FAILURE_CODES, classifySsh2Error } from '../host/ssh-failure.js';
import { CONNECTION_ERROR_INFO } from '../client-src/lib/error-copy.js';

test('classifySsh2Error: a rejected password is auth-failed, a rejected key is repairable', () => {
  const rejected = Object.assign(new Error('All configured authentication methods failed'), {
    level: 'client-authentication',
  });

  assert.equal(classifySsh2Error(rejected), SSH_FAILURE_CODES.AUTH_FAILED);
  assert.equal(
    classifySsh2Error(rejected, { privateKey: true }),
    SSH_FAILURE_CODES.KEY_NOT_AUTHORIZED,
  );
});

test('classifySsh2Error: host-key refusals map to the verifier code', () => {
  const denied = Object.assign(new Error('Host denied (verification failed)'), { level: 'handshake' });

  assert.equal(classifySsh2Error(denied), SSH_FAILURE_CODES.HOST_KEY_VERIFICATION_FAILED);
});

test('classifySsh2Error: a name that did not resolve is host-not-found, a dead port is not', () => {
  assert.equal(
    classifySsh2Error(Object.assign(new Error('getaddrinfo ENOTFOUND db.internal'), { code: 'ENOTFOUND' })),
    SSH_FAILURE_CODES.HOST_NOT_FOUND,
  );

  // The host resolved; only the port refused. Reporting "host not found" here
  // sends the operator looking for a typo that is not there.
  for (const code of ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE']) {
    assert.equal(
      classifySsh2Error(Object.assign(new Error(`network ${code}`), { code })),
      SSH_FAILURE_CODES.CONNECTION_FAILED,
      code,
    );
  }

  assert.equal(classifySsh2Error(new Error('no code at all')), SSH_FAILURE_CODES.CONNECTION_FAILED);
  assert.equal(classifySsh2Error(undefined), SSH_FAILURE_CODES.CONNECTION_FAILED);
});

test('every canonical code is one the Client error table knows', () => {
  // 从模块取文案表，而不是在 client.js 文本里找 `'code': {`：删掉真实的表项
  // 会让这里红，而注释里写一行同样的字面量不会再骗过测试。
  for (const code of Object.values(SSH_FAILURE_CODES)) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(CONNECTION_ERROR_INFO, code),
      true,
      `${code} has no entry in CONNECTION_ERROR_INFO, so it would render as the generic banner`,
    );
  }
});
