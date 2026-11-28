import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const fixture = vi.hoisted(() => ({ role: 'owner' as 'owner' | 'developer' }));
vi.mock('../../data/session', () => ({
  getSession: () => ({ status: 'authed', user: { id: 'u1', email: 'owner@test.local', displayName: 'Owner', role: fixture.role } }),
}));
vi.mock('../../data/api-backup', () => ({
  backupApi: { listJobs: vi.fn(async () => ({ jobs: [] })) },
}));

import SettingsDatabase from './SettingsDatabase';
import { ToastHost } from '../ui/Toast';

function renderPage() {
  return render(<MemoryRouter><ToastHost><SettingsDatabase /></ToastHost></MemoryRouter>);
}

beforeEach(() => { fixture.role = 'owner'; });
afterEach(() => { cleanup(); });

describe('database backup settings screen', () => {
  it('shows owner export controls and empty job state', async () => {
    renderPage();
    expect(screen.getByRole('heading', { name: /Database backup/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send verification code' })).toBeTruthy();
    expect(await screen.findByText('No backup jobs yet')).toBeTruthy();
  });

  it('locks the screen for developers', () => {
    fixture.role = 'developer';
    renderPage();
    expect(screen.getByText('Owner access only')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create encrypted export' })).toBeNull();
  });
});
