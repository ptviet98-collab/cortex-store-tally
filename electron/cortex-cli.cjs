'use strict';
// Managed by Cortex Builder: rewritten on every sync, so change the app instead.
// Connects this app to the agent CLI installed on the user's computer through the
// vendored @cortex/miniapp-cli-sdk. It works without Cortex. The page only sends a
// prompt: provider, folder, write access and saved conversation are chosen by the
// user in the native AI menu and never come from the page.

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');

const REQUEST = 'miniapp-cli:request';
const EVENT = 'miniapp-cli:event';
const RUN_TIMEOUT_MS = 10 * 60 * 1000;

let sdkPromise = null;
let agent = null;
let running = false;

const loadSdk = () => (sdkPromise ||= import('@cortex/miniapp-cli-sdk'));
const settingsFile = () => path.join(app.getPath('userData'), 'cli-settings.json');

function readSettings() {
  try {
    const value = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* first run, or an unreadable file: defaults */ }
  return {};
}

function saveSettings(patch) {
  const next = { ...readSettings(), ...patch };
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  agent = null;
}

function workingFolder(settings) {
  if (typeof settings.folder === 'string' && fs.statSync(settings.folder, { throwIfNoEntry: false })?.isDirectory()) return settings.folder;
  const folder = path.join(app.getPath('userData'), 'cli-workspace');
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

/** Write access holds only for the folder and app version the user approved. */
function writeAllowed(settings) {
  return Boolean(settings.write && settings.write.folder === settings.folder && settings.write.version === app.getVersion());
}

/** The user's choice, else the first provider whose CLI is installed. */
async function createAgent() {
  const sdk = await loadSdk();
  const settings = readSettings();
  const catalog = sdk.listCliProviders();
  const chosen = catalog.find((item) => item.id === settings.provider);
  let failure = null;
  for (const item of chosen ? [chosen] : catalog) {
    try {
      const persist = !item.ephemeral || settings.keepConversation === true;
      return sdk.createCliAgent({
        provider: item.id,
        cwd: workingFolder(settings),
        sandbox: writeAllowed(settings) && item.sandboxes.includes('workspace-write') ? 'workspace-write' : 'read-only',
        persistSession: persist,
        sessionId: persist ? settings.sessions?.[item.id] : undefined,
        timeoutMs: RUN_TIMEOUT_MS,
      });
    } catch (error) {
      failure = error;
      if (error?.code !== 'cli_unavailable') break;
    }
  }
  throw failure;
}

async function currentAgent() {
  return (agent ||= await createAgent());
}

async function handle(method, params, sender) {
  if (method === 'status') return (await currentAgent()).status();
  if (method === 'cancel') return { cancelled: Boolean(agent?.cancel()) };
  if (method !== 'run') throw Object.assign(new Error('Unsupported CLI method.'), { code: 'method_not_found', status: 404 });
  if (running) throw Object.assign(new Error('A CLI run is already active.'), { code: 'busy', status: 409 });
  running = true;
  try {
    const active = await currentAgent();
    const result = await active.run(params, { onEvent: (event) => { if (!sender.isDestroyed()) sender.send(EVENT, event); } });
    if (result.session.persistent && result.sessionId) {
      // Saved without dropping the agent, which already holds this conversation.
      saveSettings({ sessions: { ...readSettings().sessions, [result.provider]: result.sessionId } });
      agent = active;
    }
    return result;
  } finally {
    running = false;
  }
}

/** Only the app's own packaged page, in the top frame, may reach the CLI. */
function trusted(event) {
  const pages = `${pathToFileURL(path.join(__dirname, '..', 'dist')).href}/`;
  return Boolean(event.senderFrame && event.senderFrame === event.sender.mainFrame && event.senderFrame.url.startsWith(pages));
}

function change(patch) {
  if (running) agent?.cancel();
  saveSettings(patch);
  void buildMenu();
}

async function chooseFolder() {
  const picked = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: 'Folder the AI works in' });
  if (!picked.canceled && picked.filePaths[0]) change({ folder: picked.filePaths[0], write: null, sessions: {} });
}

async function toggleWrite() {
  const settings = readSettings();
  if (writeAllowed(settings)) return change({ write: null });
  if (!settings.folder) await chooseFolder();
  const { folder } = readSettings();
  if (!folder) return void buildMenu();
  const answer = await dialog.showMessageBox(BrowserWindow.getFocusedWindow() ?? undefined, {
    type: 'warning',
    buttons: ['Cancel', 'Allow file changes'],
    defaultId: 0,
    cancelId: 0,
    message: `Let the AI change files in this folder?`,
    detail: `${folder}\n\nThe agent CLI will be able to edit files there. This is asked again after an app update or a folder change.`,
  });
  change({ write: answer.response === 1 ? { folder, version: app.getVersion() } : null });
}

async function buildMenu() {
  const sdk = await loadSdk();
  const settings = readSettings();
  const providers = sdk.listCliProviders().map((item) => ({
    label: item.label,
    type: 'radio',
    checked: settings.provider === item.id,
    click: () => change({ provider: item.id }),
  }));
  const ai = {
    label: 'AI',
    submenu: [
      { label: 'Provider', submenu: [{ label: 'Automatic', type: 'radio', checked: !settings.provider, click: () => change({ provider: null }) }, ...providers] },
      { label: 'Choose folder…', click: () => void chooseFolder() },
      { label: 'Allow file changes…', type: 'checkbox', checked: writeAllowed(settings), click: () => void toggleWrite() },
      { type: 'separator' },
      { label: 'Keep conversation', type: 'checkbox', checked: settings.keepConversation === true, click: () => change({ keepConversation: settings.keepConversation !== true, sessions: {} }) },
      { label: 'New conversation', click: () => change({ sessions: {} }) },
    ],
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }, ai,
  ]));
}

/** Call once from the main process, before the first window loads. */
function registerMiniAppCli() {
  ipcMain.handle(REQUEST, async (event, input) => {
    // Errors travel as data: Electron keeps only the message of a thrown one.
    try {
      if (!trusted(event)) throw Object.assign(new Error('This page may not use the CLI.'), { code: 'forbidden', status: 403 });
      return { ok: true, result: await handle(input?.method, input?.params, event.sender) };
    } catch (error) {
      return { ok: false, error: { message: String(error?.message || error), code: error?.code || 'cli_error', status: error?.status || 500 } };
    }
  });
  app.on('before-quit', () => agent?.cancel());
  void app.whenReady().then(buildMenu).catch((error) => console.error('The AI menu is unavailable:', error));
}

module.exports = { registerMiniAppCli };
