import { installStaleBuildReload } from '@aramo/fe-foundation';

import { zoneFor } from './zones.js';

// Sign Unified Product S-2 — the one Aramo Sign application (sign.aramo.ai).
// The zone is decided from the URL before ANY other code loads: guest signing
// pages load only the signer bundle (no session, no @aramo/fe-foundation, no
// workspace code); every other path loads the signed-in workspace.
// WEB-STALE-1 — reload once when a deploy replaced the build this tab was opened with.
installStaleBuildReload();

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root container #root not found in index.html');
}

// Each zone loads through its own function so each dynamic import keeps its own
// preload list (its JS and CSS). With both imports in one if/else the bundler
// merged them into a single preload call carrying only the guest's stylesheet,
// and the workspace rendered unstyled in production.
async function startWorkspace(root: HTMLElement): Promise<void> {
  const m = await import('./workspace/boot.js');
  m.bootWorkspace(root);
}

async function startGuest(root: HTMLElement, mode: 'sign' | 'download' | 'copy' | 'form'): Promise<void> {
  const m = await import('./guest/boot.js');
  m.bootGuest(root, mode);
}

async function startCloudPicker(root: HTMLElement): Promise<void> {
  const m = await import('./cloud-picker/boot.js');
  m.bootCloudPicker(root);
}

const zone = zoneFor(window.location.pathname, window.location.search);
if (zone === 'workspace') {
  void startWorkspace(container);
} else if (zone === 'cloud-picker') {
  void startCloudPicker(container);
} else {
  void startGuest(container, zone === 'guest-download' ? 'download' : zone === 'guest-copy' ? 'copy' : zone === 'guest-form' ? 'form' : 'sign');
}
