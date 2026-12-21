const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const component = ts.transpileModule(
  fs.readFileSync(require.resolve('../src/components/dashboard/FeatureManagement.tsx'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
).outputText;

// Exercise the component's tab, edit and save callbacks against an isolated dashboard.
async function fixture() {
  const server = {
    security_password_enabled: 'true', ice_servers: '[]', relay_enabled: 'true',
    relay_max_file_size: '100', wechat_title: 'before', wechat_enabled: 'true',
  };
  const writes = [], toggles = [];
  const api = {
    getFeatures: async () => ({ success: true, features: [{ key: 'file_transfer', enabled: true }] }),
    getSiteConfig: async () => ({ success: true, configs: Object.entries(server).map(([key, value]) => ({ key, value })) }),
    updateFeature: async (...args) => { toggles.push(args); return { success: true }; },
    updateSiteConfig: async patch => {
      writes.push({ ...patch });
      Object.assign(server, patch);
      return { success: true };
    },
  };
  let cursor, mount;
  const state = [];
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }];
    },
    useCallback: fn => fn, useEffect: fn => { mount = fn; },
  };
  const mocks = { react, '@/lib/dashboard-api': { dashboardApi: api }, '@/components/ui/toast-simple': { useToast: () => ({ showToast() {} }) } };
  const exports = {};
  vm.runInNewContext(component, { exports, require: name => mocks[name] || require(name) });
  function children(node) {
    if (Array.isArray(node)) return node.flatMap(children);
    return node?.props ? [node, ...children(node.props.children)] : [];
  }
  const render = () => { cursor = 0; return children(exports.default({})); };
  render();
  mount();
  await new Promise(resolve => setImmediate(resolve));
  const tab = label => render().find(el => el.type === 'button' && el.props.children.includes(label)).props.onClick();
  const get = name => render().find(el => el.type.name === name).props;
  return { tab, get, server, api, writes, toggles };
}

test('saving one panel cannot publish hidden drafts or roll back remote updates', async () => {
  const { tab, get, server, writes } = await fixture();
  tab('安全设置');
  get('SecurityPanel').updateConfig('security_password_file_transfer', 'draft');
  get('SecurityPanel').toggleConfig('security_password_enabled');
  tab('微信群配置');
  get('ConfigInput').onChange('after');
  server.relay_enabled = 'false';
  server.wechat_enabled = 'false';
  await get('SaveButton').onSave();
  assert.deepEqual(writes, [{ wechat_title: 'after' }]);
  assert.equal(server.relay_enabled, 'false');
  assert.equal(server.wechat_enabled, 'false');
  assert.equal(server.security_password_enabled, 'true');
  assert.equal(get('SaveButton').dirty, false);
  tab('安全设置');
  assert.equal(get('SecurityPanel').configDirty, true);
  await get('SecurityPanel').saveConfig();
  assert.deepEqual(writes[1], { security_password_enabled: 'false', security_password_file_transfer: 'draft' });
  assert.equal(get('SecurityPanel').configDirty, false);
});

test('clean panels do not submit drafts from another tab and feature toggles stay immediate', async () => {
  const { tab, get, writes, toggles } = await fixture();
  tab('ICE 服务器');
  get('IceServersPanel').updateConfig('ice_servers', '[{"urls":"stun:example.org"}]');
  tab('中继设置');
  assert.equal(get('SaveButton').dirty, false);
  await get('SaveButton').onSave();
  assert.deepEqual(writes, []);
  get('Toggle').onChange();
  await get('SaveButton').onSave();
  tab('功能开关');
  await get('Toggle').onChange();
  assert.deepEqual(toggles, [['file_transfer', false]]);
  tab('ICE 服务器');
  await get('IceServersPanel').saveConfig();
  assert.deepEqual(writes, [{ relay_enabled: 'false' }, { ice_servers: '[{"urls":"stun:example.org"}]' }]);
});

test('only successful submissions advance the baseline and edits after clicking save survive', async () => {
  const { tab, get, api, writes } = await fixture();
  tab('微信群配置');
  get('ConfigInput').onChange('draft');
  const save = api.updateSiteConfig;
  api.updateSiteConfig = async () => ({ success: false });
  await get('SaveButton').onSave();
  assert.equal(get('SaveButton').dirty, true);
  api.updateSiteConfig = save;
  const saving = get('SaveButton').onSave();
  get('ConfigInput').onChange('newer');
  tab('中继设置');
  get('Toggle').onChange();
  await saving;
  assert.equal(get('SaveButton').dirty, true);
  tab('微信群配置');
  assert.equal(get('ConfigInput').value, 'newer');
  assert.equal(get('SaveButton').dirty, true);
  await get('SaveButton').onSave();
  assert.deepEqual(writes, [{ wechat_title: 'draft' }, { wechat_title: 'newer' }]);
});
