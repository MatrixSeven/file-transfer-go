// Usage: node scripts/smoke-container.mjs [locally-built-image]
// Creates only disposable, uniquely named containers/volume on a loopback port.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const image = process.argv[2] || 'chuan:local';
const scope = `chuan-smoke-${randomUUID()}`;
const volume = `${scope}-data`;
const containers = new Set();
let volumeCreated = false;
const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

function removeContainer(name) {
  docker('rm', '-f', name);
  containers.delete(name);
}
function cleanup() {
  for (const name of containers) {
    try { removeContainer(name); } catch { console.error(`Cleanup required: docker rm -f ${name}`); }
  }
  if (volumeCreated && containers.size === 0) {
    try {
      docker('volume', 'rm', volume);
      volumeCreated = false;
    } catch { console.error(`Cleanup required: docker volume rm ${volume}`); }
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  cleanup();
  process.exit(1);
});

async function request(base, path, { method = 'GET', token, body } = {}) {
  const response = await fetch(base + path, {
    method, signal: AbortSignal.timeout(3000),
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}
const login = (base, password) => request(base, '/api/dashboard/login', {
  method: 'POST', body: { username: 'admin', password },
});

async function start(suffix) {
  const name = `${scope}-${suffix}`;
  docker('create', '--name', name, '--label', `chuan.smoke=${scope}`,
    '--health-interval=1s', '-p', '127.0.0.1::8080',
    '-v', `${volume}:/app/data`,
    '-e', `CHUAN_ADMIN_PASSWORD=${suffix === 'first' ? '' : 'must-not-overwrite-existing-password'}`,
    image);
  containers.add(name);
  docker('start', name);
  const base = `http://${docker('port', name, '8080/tcp')}`;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const response = await request(base, '/api/features');
      if (response.status === 200 && response.body.success
        && docker('inspect', '--format', '{{.State.Health.Status}}', name) === 'healthy') {
        return { name, base, features: response.body };
      }
    } catch { /* The server may still be initializing the fresh database. */ }
    await delay(250);
  }
  throw new Error(`Container failed readiness: ${name}`);
}

try {
  docker('image', 'inspect', image); // Never pull a remote image as part of this test.
  docker('volume', 'create', '--label', `chuan.smoke=${scope}`, volume);
  volumeCreated = true;
  let current = await start('first');
  assert.equal(docker('exec', current.name, 'id', '-u'), '10001');
  assert.equal(docker('exec', current.name, 'stat', '-c', '%a:%u', '/app/data'), '750:10001');
  assert.equal(docker('exec', current.name, 'stat', '-c', '%a:%u', '/app/data/initial-admin-password'), '600:10001');
  const initialPassword = docker('exec', current.name, 'cat', '/app/data/initial-admin-password');
  assert.equal(initialPassword.length, 32);
  assert(!JSON.stringify(current.features).includes(initialPassword), 'Public API leaked bootstrap password');
  assert(!docker('logs', current.name).includes(initialPassword), 'Startup log leaked bootstrap password');
  assert.equal((await login(current.base, 'admin')).status, 401);
  let authenticated = await login(current.base, initialPassword);
  assert.equal(authenticated.status, 200, 'Generated initial password cannot log in');
  let token = authenticated.body.token;
  assert(token, 'Login omitted the session token');
  const home = await fetch(current.base, { signal: AbortSignal.timeout(3000) });
  assert.equal(home.status, 200);
  assert((await home.text()).includes('/_next/'), 'Embedded production frontend is missing');
  assert.equal((await request(current.base, '/api/dashboard/config', {
    method: 'PUT', token, body: { configs: { relay_auto_fallback: 'false' } },
  })).status, 200);
  console.log('PASS: non-root startup, healthcheck, embedded frontend, secure bootstrap and API login');

  removeContainer(current.name);
  current = await start('restart');
  assert.equal(current.features.config.relay_auto_fallback, 'false', 'Configuration was lost on recreation');
  assert.equal((await request(current.base, '/api/dashboard/me', { token })).status, 200);
  authenticated = await login(current.base, initialPassword);
  assert.equal(authenticated.status, 200, 'Restart replaced the initial password');
  token = authenticated.body.token;
  const changedPassword = randomUUID();
  assert.equal((await request(current.base, '/api/dashboard/change-password', {
    method: 'POST', token, body: { current_password: initialPassword, new_password: changedPassword },
  })).status, 200);
  assert.equal((await request(current.base, '/api/dashboard/me', { token })).status, 401, 'Old session survived password change');

  removeContainer(current.name);
  current = await start('changed-password');
  assert.equal(current.features.config.relay_auto_fallback, 'false');
  assert.equal((await login(current.base, initialPassword)).status, 401);
  assert.equal((await login(current.base, changedPassword)).status, 200, 'Changed password was lost on recreation');
  assert.equal((await login(current.base, 'must-not-overwrite-existing-password')).status, 401);
  console.log('PASS: configuration/session persistence, password changes and restart without credential overwrite');
} finally {
  cleanup();
}
