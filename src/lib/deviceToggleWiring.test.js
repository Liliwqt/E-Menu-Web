import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Catch UI entry points drifting from the shared atomic enrollment writer.
const here = path.dirname(fileURLToPath(import.meta.url));
const workspaceApi = fs.readFileSync(path.join(here, 'workspaceApi.js'), 'utf8');
const devicesPage = fs.readFileSync(
  path.join(here, '..', 'pages', 'DevicesPage.jsx'),
  'utf8'
);

/** The body of one function, from its declaration to the next one. */
function functionBody(source, name) {
  const start = source.indexOf(`export async function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist in workspaceApi.js`);
  const rest = source.slice(start);
  const next = rest.slice(1).search(/\nexport (async )?function |\n\/\*\*\//);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

test('register, enable, and disable share one enrollment writer', () => {
  for (const operation of ['registerDevice', 'setDeviceActive']) {
    assert.match(functionBody(workspaceApi, operation), /writeDeviceEnrollment\(database, /);
  }
});

test('activation needs a plan, but disabling a device does not', () => {
  assert.match(devicesPage, /const canEnable = canManage && hasFeature/);
  assert.match(devicesPage, /canManage && \(device\.isActive \|\| canEnable\)/);
});

test('deregistering is the off position of that one switch', () => {
  const body = functionBody(workspaceApi, 'deregisterDevice');
  assert.match(body, /setDeviceActive\(/,
    'deregistering must not be a second implementation that can drift');
});

test('the page throws the switch in both directions', () => {
  assert.match(devicesPage, /import \{[^}]*setDeviceActive[^}]*\} from '\.\.\/lib\/workspaceApi'/,
    'the page must use the shared switch');
  assert.match(devicesPage, /setDeviceActive\(user\.uid, branchId, deviceUid, !currentlyActive\)/,
    'the Enable/Disable button must pass the state it is switching to');
});

test('the deregister dialog describes something this page can undo', () => {
  assert.doesNotMatch(devicesPage, /will need to be set up again/,
    'the page can enable the device again, so it must not promise re-provisioning');
  const dialog = devicesPage.slice(devicesPage.indexOf('<ConfirmDialog'));
  assert.match(dialog, /Enable/,
    'the dialog must name the control that undoes it');
});