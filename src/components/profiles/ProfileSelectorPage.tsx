/**
 * Profile Selector Page Component
 *
 * Full-page component that shows profile selector after login
 */

'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { ProfileSelector } from './ProfileSelector';
import { LoadingSpinner } from '@/components/ui/icons';
import { useAuth } from '@/hooks/use-auth';
import { sameOriginPath } from '@/lib/safe-redirect';
import type { Profile } from '@/lib/profiles/types';

export function ProfileSelectorPage(): React.ReactElement {
  const router = useRouter();
  const searchParams = useSearchParams();
  const forceSwitch = searchParams.get('switch') === '1';
  // Where the member was going when the proxy sent them here (?redirect=/seedboxes), kept on this site.
  const destination = sameOriginPath(searchParams.get('redirect'), '/');
  const leaving = useRef(false);
  const { hasFamilyPlan, activeProfileId, isLoading: isAuthLoading, isLoggedIn, selectProfile } = useAuth();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Redirect to login if not authenticated, or to main app if profile already selected
  useEffect(() => {
    if (!isAuthLoading && !isLoggedIn) {
      router.push('/login');
    } else if (!isLoading && activeProfileId && !forceSwitch && !isAuthLoading && !leaving.current) {
      // Only with a profile the server knows. `needsProfileSelection` is also false
      // while the profiles are still loading, and leaving then loops with the proxy.
      // A full page load, never router.push. The member got here because the
      // proxy answered their navigation to this very destination with a
      // redirect to /select-profile, and the client router remembers that
      // answer: a soft navigation back to it is served from that memory, lands
      // on the page we are already on, and the screen sits on "Redirecting..."
      // for good (2026-12-30: "this hangs ... after selecting my profile when
      // logging in"). A real request carries the profile cookie that was just
      // set, and the proxy lets it through.
      leaving.current = true;
      window.location.assign(destination);
    }
  }, [isLoading, isAuthLoading, isLoggedIn, activeProfileId, forceSwitch, router, destination]);

  // Load profiles
  const loadProfiles = useCallback(async () => {
    try {
      const response = await fetch('/api/profiles');
      
      if (!response.ok) {
        throw new Error('Failed to load profiles');
      }

      const data = await response.json();
      setProfiles(data.profiles || []);
      setError(null);
    } catch (error) {
      console.error('Failed to load profiles:', error);
      setError(error instanceof Error ? error.message : 'Failed to load profiles');
    } finally {
      setIsLoading(false);
    }
  }, []);

  // Load profiles on mount
  useEffect(() => {
    loadProfiles();
  }, [loadProfiles]);

  // Handle profile selection — updates both server cookie and client state
  const handleProfileSelect = useCallback(async (profileId: string) => {
    await selectProfile(profileId);
    // The one way out after a pick, ?switch=1 included. The effect above covers
    // arriving here with nothing to choose; `leaving` keeps the two to one load.
    if (!leaving.current) {
      leaving.current = true;
      window.location.assign(destination);
    }
  }, [selectProfile, destination]);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center">
        <div className="text-center">
          <LoadingSpinner size={48} className="text-white mb-4" />
          <p className="text-gray-400">Loading profiles...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center">
        <div className="text-center max-w-md">
          <p className="text-red-400 text-lg mb-4">Failed to load profiles</p>
          <p className="text-gray-400 text-sm mb-6">{error}</p>
          <button
            onClick={loadProfiles}
            className="px-6 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors"
          >
            Try Again
          </button>
        </div>
      </div>
    );
  }

  if (profiles.length === 0) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center">
        <div className="text-center max-w-md">
          <p className="text-white text-lg mb-4">No profiles found</p>
          <p className="text-gray-400 text-sm mb-6">
            Something went wrong. Please try refreshing the page.
          </p>
          <button
            onClick={() => window.location.reload()}
            className="px-6 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors"
          >
            Refresh Page
          </button>
        </div>
      </div>
    );
  }

  // Don't render if redirecting
  if ((activeProfileId && !forceSwitch && !isLoading) || (!isLoggedIn && !isAuthLoading)) {
    return <div>Redirecting...</div>;
  }

  return (
    <ProfileSelector
      profiles={profiles}
      hasFamilyPlan={hasFamilyPlan}
      onProfileSelect={handleProfileSelect}
      onProfilesChange={loadProfiles}
    />
  );
}