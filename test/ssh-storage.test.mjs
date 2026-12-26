import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createSshStorage } from '../host/ssh-storage.js';
import {
  createFakeDshCredentials,
  createFakeDocumentStore,
  createFakeFileSystem,
  createFakeSecretStore,
} from './ssh-store-harness.mjs';

const DATA_DIR = join('fake-dsh-home', 'ssh');

test('createSshStorage: one dataDir yields every document store and the guard file under it', () => {
  const storage = createSshStorage({ dataDir: DATA_DIR, fileSystem: createFakeFileSystem() });
  assert.equal(storage.guardFile, join(DATA_DIR, 'command-guard.json'));
  assert.equal(storage.profiles.path, join(DATA_DIR, 'ssh-profiles.json'));
  assert.equal(storage.hostKeys.path, join(DATA_DIR, 'ssh-host-keys.json'));
  assert.equal(storage.audit.path, join(DATA_DIR, 'ssh-audit.json'));
  assert.equal('archives' in storage, false, 'D4：terminal-archives.json 存储槽位已删除');
  assert.equal(storage.secrets.path, join(DATA_DIR, 'ssh-key-secrets.json'));
});

test('createSshStorage: already-injected stores win over the dataDir', async () => {
  const documents = createFakeDocumentStore();
  const secretStore = createFakeSecretStore();
  const storage = createSshStorage({
    dataDir: DATA_DIR,
    documents: { profiles: documents },
    secretStore,
  });
  assert.equal(storage.profiles, documents);
  assert.equal(storage.secrets, secretStore);
  await storage.profiles.write({ version: 1, projects: {} });
  assert.deepEqual(documents.current, { version: 1, projects: {} });
});

test('createSshStorage: DSH credentials back the secret store, a malformed service falls back to the file', async () => {
  const credentials = createFakeDshCredentials();
  const bounded = createSshStorage({ dataDir: DATA_DIR, credentials });
  await bounded.secrets.writeSecret('ssh-key-master', 'opaque');
  assert.equal(
    credentials.records.get('io-workbench/ssh-key-master').payload.value,
    'opaque',
    'the credential store is the preferred backing store',
  );

  const fileSystem = createFakeFileSystem();
  const fallback = createSshStorage({ dataDir: DATA_DIR, fileSystem, credentials: { readRecord() {} } });
  await fallback.secrets.writeSecret('ssh-key-master', 'opaque');
  assert.equal(fileSystem.files.get(join(DATA_DIR, 'ssh-key-secrets.json')).includes('opaque'), true);
});
