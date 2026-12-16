import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App.js';
import { CopyApp } from './CopyApp.js';
import { DownloadApp } from './DownloadApp.js';
import { FormApp } from './FormApp.js';
import './index.css';

// DOC-4 (R-4-8) — guest signing. Standalone (no auth-consumer / ATS imports): the
// signer is authorized by the capability token, not a session. /d/:token is the
// signer's signed copy (completion email); /c/:token a copy recipient's documents
// (RECIPIENT_COPY email, M-A5 §2.2); /s/:token is the signing app; /f/:token a published form
// (FORMS-1 R-8), which hands over to /s/ once the respondent's email is proven.
export function bootGuest(container: HTMLElement, mode: 'sign' | 'download' | 'copy' | 'form'): void {
  createRoot(container).render(
    <StrictMode>{mode === 'download' ? <DownloadApp /> : mode === 'copy' ? <CopyApp /> : mode === 'form' ? <FormApp /> : <App />}</StrictMode>,
  );
}
