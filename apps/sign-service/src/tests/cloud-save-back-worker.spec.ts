import 'reflect-metadata';

import type { CloudAutoSaveRow } from '@aramo/sign';
import { describe, expect, it, vi } from 'vitest';

import { SAVE_BACK_LEASE_MS, SignCloudSaveBackWorker } from '../app/cloud-storage/cloud-save-back.worker.js';

// SIGN-FREE-PARITY-1 A6 R-2 — the save-back worker: discover, claim, run, record; one tick at a time.

const NOW = new Date('2026-12-12T12:00:00.000Z');
const job = (id: string): CloudAutoSaveRow => ({
  id,
  tenant_id: 't',
  envelope_id: 'e',
  user_id: 'u',
  provider: 'google_drive',
  status: 'PENDING',
  attempts: 0,
  next_attempt_at: NOW,
  leased_until: null,
  reason: null,
  created_at: NOW,
  updated_at: NOW,
});

function build(outcomes: Array<'DONE' | 'SKIPPED' | 'FAILED' | 'PENDING'>) {
  const repo = {
    discoverAutoSaves: vi.fn(async () => 2),
    claimAutoSaves: vi.fn(async () => outcomes.map((_, i) => job(`j${i}`))),
    finishAutoSave: vi.fn(async () => undefined),
  };
  let n = 0;
  const cloud = { runAutoSave: vi.fn(async () => ({ status: outcomes[n++] ?? 'DONE', reason: null, attempts: 1, next_attempt_at: NOW })) };
  return { worker: new SignCloudSaveBackWorker(repo as never, cloud as never), repo, cloud };
}

describe('SignCloudSaveBackWorker', () => {
  it('discovers, claims with a lease, runs each job and records its outcome', async () => {
    const { worker, repo, cloud } = build(['DONE', 'SKIPPED', 'FAILED', 'PENDING']);
    const r = await worker.tick(NOW);
    expect(r).toEqual({ discovered: 2, claimed: 4, done: 1, skipped: 1, failed: 1, retrying: 1 });
    expect(repo.claimAutoSaves).toHaveBeenCalledWith(expect.any(Number), SAVE_BACK_LEASE_MS, NOW);
    expect(cloud.runAutoSave).toHaveBeenCalledTimes(4);
    expect(repo.finishAutoSave).toHaveBeenCalledWith('j3', expect.objectContaining({ status: 'PENDING' }), NOW);
  });

  it('does not overlap itself, and is off unless SIGN_CLOUD_SAVE_BACK_ENABLED=1', async () => {
    const { worker, repo } = build([]);
    let release: () => void = () => undefined;
    repo.discoverAutoSaves.mockImplementationOnce(() => new Promise<number>((res) => (release = () => res(0))));
    const first = worker.tick(NOW);
    expect(await worker.tick(NOW)).toBeNull();
    release();
    await first;
    const before = process.env['SIGN_CLOUD_SAVE_BACK_ENABLED'];
    delete process.env['SIGN_CLOUD_SAVE_BACK_ENABLED'];
    const spy = vi.spyOn(global, 'setInterval');
    worker.onApplicationBootstrap();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    if (before !== undefined) process.env['SIGN_CLOUD_SAVE_BACK_ENABLED'] = before;
  });
});

describe('A6 R-3 — the cloud_save_back setting', () => {
  it('is optional on PUT, boolean only', async () => {
    const { validateSettings } = await import('../app/me/profile/sign-me-profile.service.js');
    const base = { date_format: 'MM/DD/YYYY', default_field_size: 'M' };
    expect(validateSettings(base, 'r')).not.toHaveProperty('cloud_save_back');
    expect(validateSettings({ ...base, cloud_save_back: false }, 'r')).toMatchObject({ cloud_save_back: false });
    expect(() => validateSettings({ ...base, cloud_save_back: 'off' }, 'r')).toThrow('cloud_save_back must be true or false');
  });
});
