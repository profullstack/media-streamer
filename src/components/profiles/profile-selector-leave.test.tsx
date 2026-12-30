import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { ProfileSelectorPage } from './ProfileSelectorPage';
import { useAuth } from '@/hooks/use-auth';
import { useRouter, useSearchParams } from 'next/navigation';

vi.mock('@/hooks/use-auth', () => ({
  useAuth: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: vi.fn(),
  useSearchParams: vi.fn(),
}));

vi.mock('./ProfileSelector', () => ({
  ProfileSelector: ({ onProfileSelect }: { onProfileSelect: (id: string) => Promise<void> }) => (
    <button data-testid="profile-selector" onClick={() => void onProfileSelect('p1')}>
      Profile Selector
    </button>
  ),
}));

const mockUseAuth = vi.mocked(useAuth);
const mockUseRouter = vi.mocked(useRouter);
const mockUseSearchParams = vi.mocked(useSearchParams);

describe('ProfileSelectorPage: leaving after a profile is chosen', () => {
  const mockPush = vi.fn();
  const assign = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'location', { configurable: true, value: { assign, reload: vi.fn() } });

    mockUseRouter.mockReturnValue({
      push: mockPush,
      replace: vi.fn(),
      refresh: vi.fn(),
      prefetch: vi.fn(),
      back: vi.fn(),
      forward: vi.fn(),
    } as any);

    mockUseSearchParams.mockReturnValue({
      get: vi.fn(() => null),
    } as any);

    mockUseAuth.mockReturnValue({
      isLoggedIn: true,
      isLoading: false,
      isTrialExpired: false,
      isPremium: false,
      user: { id: 'u1', email: 'test@example.com' } as any,
      error: null,
      refresh: vi.fn(),
      clearAuth: vi.fn(),
      profiles: [],
      activeProfileId: 'p1',
      activeProfile: null,
      isLoadingProfiles: false,
      hasFamilyPlan: true,
      needsProfileSelection: false,
      selectProfile: vi.fn(),
      refreshProfiles: vi.fn(),
    });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ profiles: [{ id: 'p1', name: 'Main' }] }),
    }) as any;
  });

  it('leaves for home with a full page load when no profile selection is needed', async () => {
    render(<ProfileSelectorPage />);

    await waitFor(() => {
      expect(assign).toHaveBeenCalledWith('/');
    });
    // Never a soft navigation: the router remembers that this destination
    // redirected here, and would bring the member straight back.
    expect(mockPush).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('goes where the member was headed, and only ever to a path on this site', async () => {
    mockUseSearchParams.mockReturnValue({
      get: vi.fn((key: string) => (key === 'redirect' ? '/seedboxes?tab=create' : null)),
    } as any);
    const { unmount } = render(<ProfileSelectorPage />);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/seedboxes?tab=create'));
    unmount();

    for (const hostile of ['https://evil.example/', '//evil.example', 'javascript:alert(1)', '/\\evil.example']) {
      assign.mockClear();
      mockUseSearchParams.mockReturnValue({ get: vi.fn((key: string) => (key === 'redirect' ? hostile : null)) } as any);
      const view = render(<ProfileSelectorPage />);
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
      view.unmount();
    }
  });

  it('stays put while a profile still has to be chosen', async () => {
    mockUseAuth.mockReturnValue({ ...mockUseAuth(), activeProfileId: null, needsProfileSelection: true });
    render(<ProfileSelectorPage />);
    await waitFor(() => expect(screen.getByTestId('profile-selector')).toBeInTheDocument());
    expect(assign).not.toHaveBeenCalled();
  });

  it('does not leave while the profiles are still loading, or the proxy sends it straight back', async () => {
    mockUseAuth.mockReturnValue({ ...mockUseAuth(), activeProfileId: null, needsProfileSelection: false, isLoadingProfiles: true });
    render(<ProfileSelectorPage />);
    await waitFor(() => expect(screen.getByTestId('profile-selector')).toBeInTheDocument());
    expect(assign).not.toHaveBeenCalled();
  });

  it('shows selector when switch=1 is present even if profile selection is not required', async () => {
    mockUseSearchParams.mockReturnValue({
      get: vi.fn((key: string) => (key === 'switch' ? '1' : null)),
    } as any);

    render(<ProfileSelectorPage />);

    await waitFor(() => {
      expect(screen.getByTestId('profile-selector')).toBeInTheDocument();
    });

    expect(mockPush).not.toHaveBeenCalledWith('/');
    expect(assign).not.toHaveBeenCalled();
  });

  it('after a pick, loads the destination once, also when switching profiles', async () => {
    const selectProfile = vi.fn().mockResolvedValue(undefined);
    mockUseAuth.mockReturnValue({ ...mockUseAuth(), activeProfileId: null, needsProfileSelection: true, selectProfile });
    for (const [params, target] of [
      [{ redirect: '/seedboxes' }, '/seedboxes'],
      [{ switch: '1' }, '/'],
    ] as [Record<string, string>, string][]) {
      assign.mockClear();
      mockUseSearchParams.mockReturnValue({ get: vi.fn((key: string) => params[key] ?? null) } as any);
      const view = render(<ProfileSelectorPage />);
      (await screen.findByTestId('profile-selector')).click();
      await waitFor(() => expect(assign).toHaveBeenCalledWith(target));
      expect(selectProfile).toHaveBeenCalledWith('p1');
      expect(assign).toHaveBeenCalledTimes(1);
      expect(mockPush).not.toHaveBeenCalled();
      view.unmount();
    }
  });
});
