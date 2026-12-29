import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import { ShareLinkButton, pageShareUrl } from './share-link-button';

describe('pageShareUrl', () => {
  it('keeps the origin and path and drops the query string and hash', () => {
    expect(pageShareUrl({ origin: 'https://bittorrented.com', pathname: '/torrents/abc123' })).toBe(
      'https://bittorrented.com/torrents/abc123'
    );
  });
});

describe('ShareLinkButton', () => {
  const writeText = vi.fn();

  beforeEach(() => {
    writeText.mockReset();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    window.history.pushState({}, '', '/torrents/abc123?file=2#t=90');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.pushState({}, '', '/');
  });

  it('renders a Share button', () => {
    render(<ShareLinkButton />);
    expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
  });

  it('copies the page link without the query string or hash and says so', async () => {
    writeText.mockResolvedValue(undefined);
    render(<ShareLinkButton />);

    fireEvent.click(screen.getByRole('button', { name: 'Share' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Link copied' })).toBeInTheDocument());
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/torrents/abc123`);
  });

  it('shows the link in a prompt when the clipboard is refused', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    const prompt = vi.spyOn(window, 'prompt').mockReturnValue(null);
    render(<ShareLinkButton />);

    fireEvent.click(screen.getByRole('button', { name: 'Share' }));

    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    expect(prompt).toHaveBeenCalledWith('Copy the link to this page:', `${window.location.origin}/torrents/abc123`);
    expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
  });
});
