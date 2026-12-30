/**
 * The form on /swarm, in a browser's shoes: what a member sees for their own
 * requests, that nothing is signed before the price is shown and the box is
 * ticked, what a locked vault looks like, and that the only place it ever
 * navigates to is a CoinPay payment page.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HireSeeder } from './hire-seeder';

const overview = {
  consent: 'I am the one putting this on the swarm. I accept takedown.',
  claimHours: 24,
  maxDays: 365,
  bases: [
    { basis: 'own', words: 'Their own work', postable: true, houseTakes: false },
    { basis: 'open-license', words: 'Open licence', postable: true, houseTakes: true },
    { basis: 'personal', words: 'Personal backup', postable: false, houseTakes: false },
  ],
  requests: [
    { offerId: 'sha256:one', description: 'An unpaid one', sizeBytes: 2 * 1024 ** 3, days: 30, state: 'unpaid', seeders: 0, fetching: 0, claimWindowEndsAt: null, expiresAt: '2027-01-29T00:00:00.000Z', chargeUsd: 1.01 },
    { offerId: 'sha256:two', description: 'A seeded one', sizeBytes: 50 * 1024 ** 3, days: 90, state: 'seeded', seeders: 1, fetching: 0, claimWindowEndsAt: null, expiresAt: '2027-03-29T00:00:00.000Z', chargeUsd: 1.3 },
    { offerId: 'sha256:three', description: 'A listed one', sizeBytes: 5 * 1024 ** 2, days: 7, state: 'listed', seeders: 0, fetching: 1, claimWindowEndsAt: null, expiresAt: '2027-01-05T00:00:00.000Z', chargeUsd: 1.01 },
  ],
};

const quote = {
  infohash: 'a'.repeat(40),
  name: null,
  sizeBytes: 2 * 1024 ** 3,
  sizeFrom: 'declared',
  days: 30,
  priceUsdPerGibMonth: '0.500000',
  priceRaised: true,
  budgetUsd: '1.000000',
  feeUsd: '0.010000',
  totalUsd: '1.010000',
  chargeUsd: 1.01,
  claimHours: 24,
  house: { takes: true, reason: null },
};

let calls: { url: string; method: string; body: Record<string, unknown> }[];
let answer: (url: string, body: Record<string, unknown>) => Response;
const assign = vi.fn();
/** What the site knows about the pasted torrent. Not on record unless a test says so. */
let lookup: Record<string, unknown>;

beforeEach(() => {
  lookup = { found: false, infohash: 'a'.repeat(40), name: null };
  calls = [];
  assign.mockReset();
  answer = () => Response.json({ quote });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, method, body });
      // The lookup the form makes when a magnet or a hash is pasted.
      if (url.startsWith('/api/openswarm/lookup')) return Response.json(lookup);
      if (method === 'GET') return Response.json(overview);
      return answer(url, body);
    })
  );
  Object.defineProperty(window, 'location', { configurable: true, value: { assign } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Fill the magnet form the way a person would. */
async function fill(): Promise<void> {
  render(<HireSeeder />);
  await screen.findByText('An unpaid one');
  fireEvent.click(screen.getByLabelText('A magnet link or an infohash'));
  fireEvent.change(screen.getByLabelText('Magnet link or infohash'), { target: { value: `magnet:?xt=urn:btih:${'a'.repeat(40)}` } });
  // Not on record, so the form asks for the size once the lookup has answered.
  fireEvent.change(await screen.findByLabelText(/^Size \(/, {}, { timeout: 3000 }), { target: { value: '2' } });
  fireEvent.change(screen.getByLabelText(/What it is/), { target: { value: 'A public dataset' } });
  fireEvent.change(screen.getByLabelText(/Licence/), { target: { value: 'CC-BY-4.0' } });
}

describe('the hire a seeder form', () => {
  it("lists the member's requests with where each one stands", async () => {
    render(<HireSeeder />);
    expect(await screen.findByText('An unpaid one')).toBeInTheDocument();
    expect(screen.getByText(/Not paid yet\. Nothing is seeded until it is\./)).toBeInTheDocument();
    expect(screen.getByText(/Being seeded by 1 until/)).toBeInTheDocument();
    expect(screen.getByText(/Paid\. A seedbox has taken it and is fetching it\./)).toBeInTheDocument();
    // Only the unpaid one can be paid for.
    expect(screen.getAllByRole('button', { name: /^Pay \$/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Pay $1.01' })).toBeInTheDocument();
    // A personal backup cannot be posted from here, and says why.
    expect(screen.getByRole('option', { name: 'Personal backup (private swarms only)' })).toBeDisabled();
  });

  it('shows the price first, and signs nothing until the box is ticked', async () => {
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Show the price' }));
    expect(await screen.findByText('$1.01')).toBeInTheDocument();
    const asked = calls.find((call) => call.method === 'POST');
    expect(asked?.body).toMatchObject({ quoteOnly: true, sizeBytes: 2 * 1024 ** 3, basis: 'open-license', license: 'CC-BY-4.0', days: 30, visibility: 'public' });
    expect(asked?.body.consent).toBeUndefined();

    const sign = screen.getByRole('button', { name: 'Sign and go to payment' });
    const before = calls.length;
    fireEvent.click(sign);
    expect(await screen.findByRole('alert')).toHaveTextContent('Tick the box above');
    expect(calls).toHaveLength(before);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Changing anything withdraws the quote and the agreement with it.
    fireEvent.change(screen.getByLabelText(/Days to keep it/), { target: { value: '60' } });
    expect(screen.queryByRole('button', { name: 'Sign and go to payment' })).not.toBeInTheDocument();
  });

  it('says next to the button why a request our seedboxes will not take cannot be paid for', async () => {
    await fill();
    const reason = 'Our seedboxes only take requests under an open licence or in the public domain.';
    answer = () => Response.json({ quote: { ...quote, house: { takes: false, reason } } });
    fireEvent.click(screen.getByRole('button', { name: 'Show the price' }));
    expect(await screen.findByText(`You cannot pay for this one: ${reason}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign and go to payment' })).toBeDisabled();
  });

  it('goes to the CoinPay payment page once signed, and nowhere else', async () => {
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Show the price' }));
    await screen.findByText('$1.01');
    fireEvent.click(screen.getByRole('checkbox'));

    answer = (_url, body) => (body.quoteOnly ? Response.json({ quote }) : Response.json({ offerId: 'sha256:new', paymentUrl: 'https://coinpayportal.com/pay/pay-1', paymentError: null }, { status: 201 }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign and go to payment' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://coinpayportal.com/pay/pay-1'));
    expect(calls.at(-2)?.body).toMatchObject({ consent: true });

    // A payment URL that is not CoinPay's is never followed.
    assign.mockReset();
    answer = () => Response.json({ paymentUrl: 'https://evil.test/pay/pay-1' });
    fireEvent.click(screen.getByRole('button', { name: 'Pay $1.01' }));
    expect(await screen.findByText('Checkout is not available right now')).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
    expect(calls.at(-1)?.url).toBe('/api/openswarm/pay2seed/offers/sha256%3Aone/checkout');
  });

  it('answers a locked vault with the way to unlock it', async () => {
    await fill();
    fireEvent.click(screen.getByRole('button', { name: 'Show the price' }));
    await screen.findByText('$1.01');
    fireEvent.click(screen.getByRole('checkbox'));
    answer = () =>
      Response.json({ error: 'Your key vault is locked: unlock it in Settings > Key vault to resume.', code: 'vault_locked', locked: true }, { status: 423 });
    fireEvent.click(screen.getByRole('button', { name: 'Sign and go to payment' }));
    const link = await screen.findByRole('link', { name: 'Settings > Key vault' });
    expect(link).toHaveAttribute('href', '/settings?tab=vault');
    expect(assign).not.toHaveBeenCalled();
  });

  it('warns before the price that our seedboxes will not take some bases', async () => {
    render(<HireSeeder />);
    await screen.findByText('An unpaid one');
    expect(screen.queryByText(/Our seedboxes only take requests under an open licence/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/On what basis/), { target: { value: 'own' } });
    expect(screen.getByText(/Our seedboxes only take requests under an open licence/)).toBeInTheDocument();
  });

  it('takes a bare infohash, finds the torrent on record and does not ask for a size', async () => {
    lookup = { found: true, infohash: '7abd242bcc039e5fdb4d042d664bd35acf980820', name: 'Some Album (2025)', sizeBytes: 122_517_889, fileCount: 11, source: 'index' };
    render(<HireSeeder />);
    await screen.findByText('An unpaid one');
    fireEvent.click(screen.getByLabelText('A magnet link or an infohash'));
    fireEvent.change(screen.getByLabelText('Magnet link or infohash'), { target: { value: '7abd242bcc039e5fdb4d042d664bd35acf980820' } });

    expect(await screen.findByText('Some Album (2025)', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByText(/0\.1 GB, 11 files\. The size is from/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Size \(/)).not.toBeInTheDocument();
    expect(calls.some((call) => call.url === '/api/openswarm/lookup?q=7abd242bcc039e5fdb4d042d664bd35acf980820')).toBe(true);

    // The quote is asked for with the hash alone: the server looks the size up itself.
    fireEvent.change(screen.getByLabelText(/What it is/), { target: { value: 'A public dataset' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show the price' }));
    await screen.findByText('$1.01');
    const asked = calls.find((call) => call.method === 'POST');
    expect(asked?.body.magnet).toBe('7abd242bcc039e5fdb4d042d664bd35acf980820');
    expect(asked?.body.sizeBytes).toBeUndefined();
  });

  it('does not look anything up for text that is neither a magnet nor a hash', async () => {
    render(<HireSeeder />);
    await screen.findByText('An unpaid one');
    fireEvent.click(screen.getByLabelText('A magnet link or an infohash'));
    fireEvent.change(screen.getByLabelText('Magnet link or infohash'), { target: { value: 'hello there' } });
    // The size field is there at once, and nothing was asked of the server.
    expect(screen.getByLabelText(/^Size \(/)).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(calls.some((call) => call.url.startsWith('/api/openswarm/lookup'))).toBe(false);
  });

  it('makes a torrent from files on this device, and stays on the page to upload them once posted', async () => {
    render(<HireSeeder />);
    await screen.findByText('An unpaid one');
    fireEvent.click(screen.getByLabelText('Files on this device'));
    const data = new Uint8Array(300_000).fill(5);
    fireEvent.change(screen.getByLabelText('Choose files'), { target: { files: [new File([data], 'talk.mp3')] } });
    expect(await screen.findByText(/1 file, /)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Make the torrent' }));

    // The magnet is there before anything is posted or uploaded.
    const infohash = (await screen.findByText(/^Infohash: [0-9a-f]{40}$/)).textContent?.slice(10) as string;
    expect(screen.getByText(new RegExp(`^magnet:\\?xt=urn:btih:${infohash}&dn=talk\\.mp3&tr=`))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download the .torrent' })).toBeInTheDocument();
    expect(calls.filter((call) => call.method !== 'GET')).toEqual([]);

    fireEvent.change(screen.getByLabelText(/What it is/), { target: { value: 'A talk I gave' } });
    fireEvent.change(screen.getByLabelText(/Licence/), { target: { value: 'CC-BY-4.0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show the price' }));
    await screen.findByText('$1.01');
    const quoted = calls.find((call) => call.method === 'POST');
    // The request carries the .torrent itself, so its size is a fact and the seedbox can be handed it.
    const torrent = Buffer.from(String(quoted?.body.torrent), 'base64').toString('latin1');
    expect(torrent.startsWith('d8:announce')).toBe(true);
    expect(torrent).toContain('4:name8:talk.mp3');
    expect(torrent).toContain('6:lengthi300000e');

    answer = (url) =>
      url.includes('/uploads/')
        ? Response.json({ error: 'no such offer' }, { status: 404 })
        : Response.json({ offerId: 'sha256:new', paymentUrl: 'https://coinpayportal.com/pay/abc', paymentError: null }, { status: 201 });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign and go to payment' }));

    // It does not leave: the payment opens in another tab and the files stay in this one.
    const pay = await screen.findByRole('link', { name: /Pay for it/ });
    expect(pay).toHaveAttribute('href', 'https://coinpayportal.com/pay/abc');
    expect(pay).toHaveAttribute('target', '_blank');
    expect(assign).not.toHaveBeenCalled();
    await waitFor(() => expect(calls.some((call) => call.url === '/api/openswarm/uploads/sha256%3Anew')).toBe(true));
  });
});
