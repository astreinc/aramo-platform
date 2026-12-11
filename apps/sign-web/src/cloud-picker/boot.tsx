import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { GooglePickerPage } from './GooglePickerPage';

// SIGN-FREE-PARITY-1 A4 G-4 — the cloud-picker zone (/cloud/google-picker): Google's picker for
// the Aramo Sign app. Standalone: no session, no workspace code (zones.spec.ts).
export function bootCloudPicker(container: HTMLElement): void {
  document.title = 'Google Drive · Aramo Sign';
  createRoot(container).render(
    <StrictMode>
      <GooglePickerPage />
    </StrictMode>,
  );
}
