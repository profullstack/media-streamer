/**
 * /hire-a-seeder: what keeping a torrent seeded costs and what we take. Public.
 *
 * The form itself (/swarm) is for members with a plan and answers everyone else
 * with a redirect, so this is the page links from outside point at. The numbers
 * are the ones a quote is made from (src/lib/openswarm/house/policy.ts).
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { MainLayout } from '@/components/layout';
import { totalWithFee } from '@/lib/openswarm/lanes';
import { siteOrigin } from '@/lib/public-sitemap';
import { hireMinBudget, hirePrice, houseMaxBytes } from '@/lib/openswarm/house/policy';

export const dynamic = 'force-dynamic';

const TITLE = 'Keep a torrent seeded for $1 a month';
const DESCRIPTION =
  'Our seedboxes hold your openly licensed or public domain torrent, up to 100 GB, and check it every six hours. No server to run.';

// Absolute: with no metadataBase a relative image resolves to http://localhost:3000.
const CARD = `${siteOrigin()}/hire-a-seeder/card.png`;

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: '/hire-a-seeder' },
  openGraph: { title: TITLE, description: DESCRIPTION, url: `${siteOrigin()}/hire-a-seeder`, images: [{ url: CARD, width: 1200, height: 630 }] },
  twitter: { card: 'summary_large_image', title: TITLE, description: DESCRIPTION, images: [CARD] },
};

const STEPS = [
  { title: 'Paste the torrent', text: 'A .torrent file, a magnet link or just the infohash. You can also upload the files and we make the torrent.' },
  { title: 'Say why it may be shared', text: 'Name the open licence, or say it is in the public domain. You sign that claim and it is public.' },
  { title: 'Pay, and it is seeded', text: 'One of our seedboxes takes it within minutes of the payment settling. Your request page shows peers, bytes uploaded and every check.' },
];

export default function HireASeederPage(): React.ReactElement {
  const monthly = Number(totalWithFee(hireMinBudget())).toFixed(2);
  const perGb = Number(totalWithFee(hirePrice())).toFixed(2);
  const max = Math.round(houseMaxBytes() / 1024 ** 3);

  return (
    <MainLayout>
      <div className="mx-auto max-w-3xl space-y-10">
        <header className="text-center">
          <h1 className="text-3xl font-bold text-text-primary">Keep a torrent seeded</h1>
          <p className="mt-4">
            <span className="text-5xl font-bold text-text-primary">${monthly}</span>{' '}
            <span className="text-text-muted">a month per torrent, up to 100 GB</span>
          </p>
          <p className="mx-auto mt-4 max-w-xl text-text-secondary">
            Datasets, model weights, disc images, recordings: a torrent dies when the last person closes their laptop. Our
            seedboxes stay on.
          </p>
          <Link
            href="/swarm"
            className="mt-6 inline-block rounded-lg bg-accent-primary px-6 py-3 font-medium text-white hover:bg-accent-primary/90"
          >
            Hire a seeder
          </Link>
          <p className="mt-3 text-sm text-text-muted">
            You need an account with a plan, from $4.99 a year. The free 3-day trial counts.{' '}
            <Link href="/pricing" className="text-accent-primary hover:underline">
              See the plans
            </Link>
          </p>
        </header>

        <section>
          <h2 className="mb-4 text-lg font-semibold text-text-primary">How it works</h2>
          <ol className="grid gap-4 sm:grid-cols-3">
            {STEPS.map((step, index) => (
              <li key={step.title} className="rounded-xl border border-border-subtle bg-bg-secondary p-5">
                <h3 className="font-medium text-text-primary">
                  {index + 1}. {step.title}
                </h3>
                <p className="mt-2 text-sm text-text-secondary">{step.text}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className="text-text-secondary">
          <h2 className="mb-3 text-lg font-semibold text-text-primary">What you pay, exactly</h2>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>${monthly} for each 30 days, for any torrent up to 100 GB. Fewer days cost the same as 30.</li>
            <li>
              Larger torrents, up to {max} GB, are ${perGb} per GB a month.
            </li>
            <li>One copy, on one of our seedboxes, checked every six hours.</li>
            <li>Pay in crypto through CoinPay. It does not renew by itself.</li>
          </ul>
        </section>

        <section className="text-text-secondary">
          <h2 className="mb-3 text-lg font-semibold text-text-primary">What we do not take</h2>
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>Anything that is not under an open licence or in the public domain. A notice can void a claim at any time.</li>
            <li>Private torrents. Requests are public, and so is the claim you sign.</li>
          </ul>
          <p className="mt-4 text-sm">
            Refunds for unused time are not automatic yet. Rather earn than pay?{' '}
            <Link href="/free-music/seed" className="text-accent-primary hover:underline">
              Seed our music for USDC
            </Link>
            .
          </p>
        </section>
      </div>
    </MainLayout>
  );
}
