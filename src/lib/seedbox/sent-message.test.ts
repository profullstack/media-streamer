import { describe, expect, it } from 'vitest';

import { sentMessage } from './sent-message';

describe('sentMessage', () => {
  it('names the box that was picked', () => {
    expect(sentMessage({ message: 'Sent via HTTP', seedbox: { name: 'vienna' } })).toBe('Sent via HTTP (vienna)');
  });

  it('says so when the torrent was already there, instead of "sent"', () => {
    expect(sentMessage({ message: 'Sent via HTTP', seedbox: { name: 'vienna' }, already: true })).toBe(
      'Already on vienna: not sent again'
    );
    expect(sentMessage({ already: true })).toBe('Already on your seedbox: not sent again');
  });

  it('falls back when the server sent no name or message', () => {
    expect(sentMessage({})).toBe('Sent to seedbox');
    expect(sentMessage({ seedbox: { name: null } })).toBe('Sent to seedbox');
    expect(sentMessage({ seedbox: { name: '  ' } })).toBe('Sent to seedbox');
  });
});
