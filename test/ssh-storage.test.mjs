import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createSshStorage } from '../host/ssh-storage.js';
import {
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

