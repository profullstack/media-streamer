import React from 'react';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { HashAndMagnet } from './hash-and-magnet';

const HASH = 'f'.repeat(40);

it('shows the infohash and copies a magnet with the name and trackers', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  render(<HashAndMagnet infohash={HASH} name="Þrøngva" />);
  expect(screen.getByText(HASH)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Copy magnet' }));
  expect(await screen.findByText('Copied')).toBeTruthy();
  expect(writeText.mock.calls[0]?.[0]).toMatch(new RegExp(`^magnet:\\?xt=urn:btih:${HASH}&dn=%C3%9Er%C3%B8ngva&tr=`));
});

it('shows nothing for a row without a real infohash', () => {
  const { container } = render(<HashAndMagnet infohash="" name="x" />);
  expect(container.innerHTML).toBe('');
});
