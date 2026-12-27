-- hdtilt Connect
-- Stores a user's hdtilt.com OAuth tokens (server-side only) and tags the
-- IPTV playlists imported from their hdtilt library so a re-sync updates the
-- same rows instead of duplicating them.

-- ============================================
-- HDTILT ACCOUNTS TABLE
-- ============================================
-- One connection per user. Tokens are the user's own; they are stored here
-- only and never returned to the client. expires_at is epoch milliseconds.
CREATE TABLE hdtilt_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL UNIQUE,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    expires_at BIGINT,
    connected_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
    last_synced_at TIMESTAMPTZ,
    library_version TEXT
);

CREATE INDEX idx_hdtilt_accounts_user_id ON hdtilt_accounts(user_id);

-- ============================================
-- ROW LEVEL SECURITY (RLS)
-- ============================================
ALTER TABLE hdtilt_accounts ENABLE ROW LEVEL SECURITY;

-- The owner may read/manage their own row. Tokens still never leave the server:
-- app code reads them with the service role, never with the anon/user key.
CREATE POLICY "Users can view their own hdtilt account"
    ON hdtilt_accounts FOR SELECT
    USING (auth.uid() = user_id);

CREATE POLICY "Users can insert their own hdtilt account"
    ON hdtilt_accounts FOR INSERT
    WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update their own hdtilt account"
    ON hdtilt_accounts FOR UPDATE
    USING (auth.uid() = user_id);

CREATE POLICY "Users can delete their own hdtilt account"
    ON hdtilt_accounts FOR DELETE
    USING (auth.uid() = user_id);

-- Service role manages all rows (server-side token storage / refresh / sync).
CREATE POLICY "Service role can manage hdtilt accounts"
    ON hdtilt_accounts FOR ALL
    USING (auth.role() = 'service_role');

-- ============================================
-- IPTV PLAYLISTS: tag hdtilt-sourced rows
-- ============================================
-- Nullable: existing manually-added playlists keep hdtilt_id = NULL. The sync
-- dedupes on this id (then name) so re-pulling updates in place.
ALTER TABLE iptv_playlists ADD COLUMN hdtilt_id TEXT;

CREATE INDEX idx_iptv_playlists_user_hdtilt ON iptv_playlists(user_id, hdtilt_id)
    WHERE hdtilt_id IS NOT NULL;
