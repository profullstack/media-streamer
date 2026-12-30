'use client';

/**
 * Auth Context
 *
 * Provides cached authentication state across the entire app.
 * Fetches auth status once on mount and caches it across route changes,
 * eliminating the per-navigation fetch that blocks rendering on slow devices.
 * 
 * Now includes Netflix-style profiles management.
 */

import { createContext, useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import type { Profile } from '@/lib/profiles/types';

export interface AuthUser {
  id: string;
  email: string;
  subscription_tier?: 'free' | 'trial' | 'premium' | 'family';
  subscription_expired?: boolean;
  trial_expired?: boolean;
  trial_expires_at?: string;
  subscription_expires_at?: string;
  display_name?: string;
  avatar_url?: string;
  is_admin?: boolean;
}

export interface AuthContextValue {
  isLoading: boolean;
  isLoggedIn: boolean;
  isPremium: boolean;
  isTrialExpired: boolean;
  user: AuthUser | null;
  error: string | null;
  refresh: () => void;
  clearAuth: () => void;
  // Profile management
  profiles: Profile[];
  activeProfileId: string | null;
  activeProfile: Profile | null;
  isLoadingProfiles: boolean;
  hasFamilyPlan: boolean;
  needsProfileSelection: boolean;
  selectProfile: (profileId: string) => Promise<void>;
  refreshProfiles: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * How long cached auth data is considered fresh (ms).
 * During this window, navigations reuse cached data without refetching.
 */
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

interface AuthProviderProps {
  children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps): React.ReactElement {
  const [isLoading, setIsLoading] = useState(true);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastFetchedAt = useRef<number>(0);
  const fetchInFlight = useRef<Promise<void> | null>(null);
  
  // Profiles state
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState<string | null>(null);
  const [isLoadingProfiles, setIsLoadingProfiles] = useState(false);
  const profilesLastFetchedAt = useRef<number>(0);

  const fetchAuthState = useCallback(async (force = false): Promise<void> => {
    const now = Date.now();

    // If we have cached data and it's still fresh, skip the fetch
    if (!force && lastFetchedAt.current > 0 && now - lastFetchedAt.current < CACHE_TTL_MS) {
      setIsLoading(false);
      return;
    }

    // If a fetch is already in flight, wait for it instead of duplicating
    if (fetchInFlight.current) {
      await fetchInFlight.current;
      return;
    }

    // Only show loading spinner on the very first fetch (no cached data yet)
    if (lastFetchedAt.current === 0) {
      setIsLoading(true);
    }
    setError(null);

    const doFetch = async (): Promise<void> => {
      try {
        // Always ask the server: a cached answer from before a sign-in reads as signed out.
        const response = await fetch('/api/auth/me', { cache: 'no-store' });

        if (!response.ok) {
          // Don't cache failed responses — let the next navigation retry
          setUser(null);
          return;
        }

        const data = await response.json() as { user: AuthUser | null };
        setUser(data.user);
        // Only cache successful responses — transient failures shouldn't
        // lock the user out for the full cache TTL
        lastFetchedAt.current = Date.now();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        setError(message);
        setUser(null);
      } finally {
        setIsLoading(false);
        fetchInFlight.current = null;
      }
    };

    fetchInFlight.current = doFetch();
    await fetchInFlight.current;
  }, []);

  useEffect(() => {
    void fetchAuthState();
  }, [fetchAuthState]);

  const refresh = useCallback(() => {
    lastFetchedAt.current = 0; // force refetch
    void fetchAuthState(true);
  }, [fetchAuthState]);

  // Immediately clear all auth + profile state (used on logout)
  const clearAuth = useCallback(() => {
    setUser(null);
    setProfiles([]);
    setActiveProfileId(null);
    lastFetchedAt.current = 0;
    profilesLastFetchedAt.current = 0;
    profilesFetched.current = false;
    // Clear all client-side storage on logout
    if (typeof window !== 'undefined') {
      localStorage.clear();
    }
  }, []);

  // Profile management functions
  const refreshProfiles = useCallback(async (): Promise<void> => {
    if (!user) {
      setProfiles([]);
      setActiveProfileId(null);
      return;
    }

    try {
      setIsLoadingProfiles(true);
      const response = await fetch('/api/profiles');

      if (!response.ok) {
        throw new Error('Failed to load profiles');
      }

      const data = await response.json();
      const userProfiles = data.profiles || [];
      setProfiles(userProfiles);
      profilesLastFetchedAt.current = Date.now();

      // Restore active profile on reload
      if (!activeProfileId) {
        // 1. Check server cookie (set when user selected a profile this session)
        const serverActiveId = data.activeProfileId;
        if (serverActiveId && userProfiles.some((p: Profile) => p.id === serverActiveId)) {
          setActiveProfileId(serverActiveId);
        } else {
          // 2. Check device-local default (localStorage bypass)
          const deviceDefault = typeof window !== 'undefined' 
            ? localStorage.getItem('default-profile-id') 
            : null;
          if (deviceDefault && userProfiles.some((p: Profile) => p.id === deviceDefault)) {
            // Active only once the server has set the cookie. Marking it active
            // first made /select-profile leave at once, which cancelled this
            // request; the proxy saw no cookie and sent the page back, forever.
            const saved = await fetch(`/api/profiles/${deviceDefault}/select`, { method: 'POST' })
              .then((r) => r.ok)
              .catch(() => false);
            if (saved) setActiveProfileId(deviceDefault);
          }
        }
      }
    } catch (error) {
      console.error('Failed to load profiles:', error);
      setProfiles([]);
    } finally {
      setIsLoadingProfiles(false);
    }
  }, [user, activeProfileId]);

  const selectProfile = useCallback(async (profileId: string): Promise<void> => {
    try {
      const response = await fetch(`/api/profiles/${profileId}/select`, {
        method: 'POST',
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || 'Failed to select profile');
      }

      setActiveProfileId(profileId);
    } catch (error) {
      console.error('Failed to select profile:', error);
      throw error;
    }
  }, []);

  // Load profiles when user changes
  const profilesFetched = useRef(false);
  useEffect(() => {
    if (user && !profilesFetched.current && !isLoadingProfiles) {
      profilesFetched.current = true;
      void refreshProfiles();
    } else if (!user) {
      profilesFetched.current = false;
      setProfiles([]);
      setActiveProfileId(null);
    }
  }, [user, isLoadingProfiles, refreshProfiles]);

  // Check if user has family plan for multiple profiles
  const hasFamilyPlan = user?.subscription_tier === 'family';

  // Get active profile object
  const activeProfile = profiles.find(p => p.id === activeProfileId) || null;

  const isLoggedIn = user !== null;

  // Show profile selection when logged in with profiles but none actively selected
  // Users bypass this by setting a default profile
  const needsProfileSelection = isLoggedIn && profiles.length > 0 && !activeProfileId;
  const isPremium =
    (user?.subscription_tier === 'trial' ||
    user?.subscription_tier === 'premium' ||
    user?.subscription_tier === 'family') &&
    user?.subscription_expired !== true;
  const isTrialExpired = user?.trial_expired === true;

  return (
    <AuthContext.Provider
      value={{ 
        isLoading, 
        isLoggedIn, 
        isPremium, 
        isTrialExpired, 
        user, 
        error, 
        refresh,
        clearAuth,
        // Profile management
        profiles,
        activeProfileId,
        activeProfile,
        isLoadingProfiles,
        hasFamilyPlan,
        needsProfileSelection,
        selectProfile,
        refreshProfiles,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
