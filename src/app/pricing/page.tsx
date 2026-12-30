'use client';

/**
 * Pricing Page
 *
 * Subscription plans with crypto payment support.
 * No free tier - all users start with a 3-day trial.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { MainLayout } from '@/components/layout';
import { cn } from '@/lib/utils';
import { useSupportedCoins } from '@/hooks/use-supported-coins';
import { PAID_FEATURES, WATCH_PARTY_HOST } from '@/lib/legal-mode';
import { useAuth } from '@/hooks/use-auth';

interface PlanFeature {
  text: string;
  included: boolean;
}

interface Plan {
  id: 'trial' | 'premium' | 'family';
  name: string;
  price: string;
  period: string;
  description: string;
  features: PlanFeature[];
  cta: string;
  popular?: boolean;
  isTrial?: boolean;
}

/**
 * Symbol mapping for crypto display
 */
const cryptoSymbols: Record<string, string> = {
  BTC: '₿',
  ETH: 'Ξ',
  LTC: 'Ł',
  SOL: '◎',
  POL: '⬡',
  USDT: '₮',
  USDC: '$',
  USDC_ETH: '$',
  USDC_POL: '$',
  USDC_SOL: '$',
};

/**
 * What a plan opens, in the words of the list the proxy enforces (src/lib/legal-mode.ts).
 * This page used to promise torrent search and streaming, which legal mode answers 410:
 * a member paid, found none of it and asked for the money back. It lists only what is on.
 */
const PLAN_FEATURES: PlanFeature[] = [
  { text: 'Live TV from your own IPTV playlist', included: true },
  { text: 'Your own seedbox, streamed here', included: true },
  { text: 'Go live on c0mpute Live in one click', included: true },
  { text: 'Host watch parties (up to 50 people)', included: true },
  { text: 'News with AI summaries and audio', included: true },
  { text: 'RSS reader and Finance', included: true },
  { text: 'No ads', included: true },
];

const UPGRADE_LABELS: Record<string, string> = {
  ...Object.fromEntries([...PAID_FEATURES, WATCH_PARTY_HOST].map((f) => [f.key, f.label])),
  // The "Go ad-free" link beside the free account's sponsored line.
  'no-ads': 'An ad-free account',
};

const plans: Plan[] = [
  {
    id: 'trial',
    name: '3-Day Trial',
    price: '$0',
    period: 'for 3 days',
    description: 'Try every Premium feature free for 3 days',
    features: [...PLAN_FEATURES, { text: 'Full access for 3 days', included: true }],
    cta: 'Start Free Trial',
    isTrial: true,
  },
  {
    id: 'premium',
    name: 'Premium',
    price: '$4.99',
    period: 'per year',
    description: 'Your own tools, for personal use',
    features: [...PLAN_FEATURES, { text: 'Priority support', included: true }],
    cta: 'Subscribe Now',
    popular: true,
  },
  {
    id: 'family',
    name: 'Family',
    price: '$9.99',
    period: 'per year',
    description: 'Share with up to 10 family members',
    features: [
      { text: 'Everything in Premium', included: true },
      { text: 'Up to 10 family members', included: true },
      { text: 'Shared Live TV playlists', included: true },
      { text: 'Family watch parties', included: true },
      { text: 'Individual profiles', included: true },
      { text: 'Priority support', included: true },
    ],
    cta: 'Subscribe Now',
  },
];

export default function PricingPage(): React.ReactElement {
  const router = useRouter();
  // Shown on the page; the buyer picks on CoinPay's checkout (any of these, or PayPal).
  const { coins, isLoading: isLoadingCoins, error: coinsError } = useSupportedCoins();
  const [selectedPlan, setSelectedPlan] = useState<Plan | null>(null);
  const { isLoggedIn, isLoading: authLoading } = useAuth();

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // ?upgrade=<feature key>: read after mount, so the page prerenders without it.
  const [upgrade, setUpgrade] = useState<string | null>(null);
  useEffect(() => {
    const key = new URLSearchParams(window.location.search).get('upgrade') ?? '';
    setUpgrade(UPGRADE_LABELS[key] ?? null);
  }, []);

  const handlePlanSelect = (plan: Plan): void => {
    if (plan.isTrial) {
      // Start trial - redirect to signup
      router.push('/signup?trial=true');
      return;
    }
    // Signed out: a plan is bought from an account, so the way in comes first.
    if (!authLoading && !isLoggedIn) {
      router.push(`/signup?plan=${plan.id}`);
      return;
    }
    setSelectedPlan(plan);
    setError(null);
  };

  const handlePayment = async (): Promise<void> => {
    if (!selectedPlan || selectedPlan.isTrial) return;

    setIsLoading(true);
    setError(null);

    try {
      const response = await fetch('/api/payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plan: selectedPlan.id,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Payment failed');
      }

      // CoinPay hosted checkout: the buyer picks any coin or PayPal there.
      if (data.paymentUrl) {
        window.location.href = data.paymentUrl;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Payment failed');
    } finally {
      setIsLoading(false);
    }
  };

  const closeModal = (): void => {
    setSelectedPlan(null);
    setError(null);
  };

  return (
    <MainLayout>
      <div className="space-y-12">
        {/* Sent here by the gate: say which feature asked for a plan */}
        {upgrade ? (
          <div
            role="status"
            className="mx-auto max-w-2xl rounded-xl border border-accent-primary bg-accent-primary/10 p-4 text-center text-text-primary"
          >
            <strong>{upgrade}</strong> is part of a paid plan. Pick one below and it opens as soon as the payment confirms.
          </div>
        ) : null}

        {/* Header */}
        <div className="text-center">
          <h1 className="text-3xl font-bold text-text-primary mb-3">
            Simple, Transparent Pricing
          </h1>
          <p className="text-text-secondary max-w-lg mx-auto">
            Start with a free 3-day trial. Pay with crypto for complete privacy.
            All paid plans include a 30-day money-back guarantee.
          </p>
          <p className="text-text-secondary text-sm max-w-lg mx-auto mt-2">
            Deposit $99 in your CoinPay wallet and get a free month:{' '}
            <a href="https://coinpayportal.com/pass" className="underline">CoinPay Pass</a>
          </p>
          {!authLoading && !isLoggedIn ? (
            <p className="text-text-secondary text-sm max-w-lg mx-auto mt-3">
              Accounts are invite only. Have an invite?{' '}
              <a href="/signup" className="text-accent-primary hover:underline">Create your account</a>
              {' · '}
              <a href="/login?redirect=%2Fpricing" className="text-accent-primary hover:underline">Sign in</a>
            </p>
          ) : null}
        </div>

        {/* Plans */}
        <div className="grid gap-8 lg:grid-cols-3 max-w-5xl mx-auto">
          {plans.map((plan) => (
            <div
              key={plan.name}
              className={cn(
                'relative rounded-2xl border p-6',
                plan.popular
                  ? 'border-accent-primary bg-accent-primary/5'
                  : plan.isTrial
                  ? 'border-status-success bg-status-success/5'
                  : 'border-border-subtle bg-bg-secondary'
              )}
            >
              {plan.popular ? <div className="absolute -top-3 left-1/2 -translate-x-1/2">
                  <span className="rounded-full bg-accent-primary px-3 py-1 text-xs font-semibold text-white">
                    Most Popular
                  </span>
                </div> : null}
              {plan.isTrial ? <div className="absolute -top-3 left-1/2 -translate-x-1/2">
                  <span className="rounded-full bg-status-success px-3 py-1 text-xs font-semibold text-white">
                    Free Trial
                  </span>
                </div> : null}

              <div className="text-center mb-6">
                <h2 className="text-xl font-semibold text-text-primary mb-2">{plan.name}</h2>
                <div className="flex items-baseline justify-center gap-1">
                  <span className="text-4xl font-bold text-text-primary">{plan.price}</span>
                  <span className="text-text-muted">/{plan.period}</span>
                </div>
                <p className="text-sm text-text-secondary mt-2">{plan.description}</p>
              </div>

              <ul className="space-y-3 mb-6">
                {plan.features.map((feature, index) => (
                  <li key={index} className="flex items-center gap-3">
                    <span
                      className={cn(
                        'flex h-5 w-5 items-center justify-center rounded-full text-xs',
                        feature.included
                          ? 'bg-status-success/20 text-status-success'
                          : 'bg-bg-tertiary text-text-muted'
                      )}
                    >
                      {feature.included ? '✓' : '×'}
                    </span>
                    <span
                      className={cn(
                        'text-sm',
                        feature.included ? 'text-text-primary' : 'text-text-muted'
                      )}
                    >
                      {feature.text}
                    </span>
                  </li>
                ))}
              </ul>

              <button
                onClick={() => handlePlanSelect(plan)}
                className={cn(
                  'w-full rounded-lg py-3 font-medium transition-colors',
                  plan.popular
                    ? 'bg-accent-primary text-white hover:bg-accent-primary/90'
                    : plan.isTrial
                    ? 'bg-status-success text-white hover:bg-status-success/90'
                    : 'bg-bg-tertiary text-text-primary hover:bg-bg-hover'
                )}
              >
                {plan.cta}
              </button>
            </div>
          ))}
        </div>

        <p className="text-center text-sm text-text-secondary">
          Every account keeps podcasts, email, invites and joining watch parties.{' '}
          <a href="/features" className="text-accent-primary hover:underline">
            See everything a plan includes
          </a>
        </p>

        {/* Hiring a seeder: /swarm itself is for members, so its price is said here (HUB_FEE_BPS, hirePrice). */}
        <section
          id="seeding"
          className="mx-auto max-w-3xl rounded-2xl border border-border-subtle bg-bg-secondary p-6 text-center"
        >
          <h2 className="text-xl font-semibold text-text-primary">Keep a torrent seeded</h2>
          <p className="mt-2">
            <span className="text-4xl font-bold text-text-primary">$1</span>{' '}
            <span className="text-text-muted">/month per torrent, up to 100 GB</span>
          </p>
          <p className="mx-auto mt-3 max-w-xl text-sm text-text-secondary">
            Our seedboxes keep it online and check it every six hours. Larger torrents, up to 500 GB, are $0.01 per GB a
            month. For openly licensed and public domain torrents only. Needs a paid plan, from $4.99 a year.
          </p>
          <Link
            href="/swarm"
            className="mt-4 inline-block rounded-lg bg-accent-primary px-5 py-2.5 font-medium text-white hover:bg-accent-primary/90"
          >
            Hire a seeder
          </Link>
        </section>

        {/* Payment Methods */}
        <div className="text-center">
          <h3 className="text-lg font-semibold text-text-primary mb-4">
            Pay with Crypto or PayPal
          </h3>
          {isLoadingCoins ? (
            <div className="flex items-center justify-center gap-2">
              <div className="h-4 w-4 animate-spin rounded-full border-2 border-accent-primary border-t-transparent" />
              <span className="text-sm text-text-muted">Loading payment methods...</span>
            </div>
          ) : coinsError ? (
            <p className="text-sm text-status-error">{coinsError}</p>
          ) : (
            <div className="flex items-center justify-center gap-6 flex-wrap">
              {coins.map((coin) => (
                <div key={coin.symbol} className="flex items-center gap-2 text-text-secondary">
                  <span className="text-2xl">{cryptoSymbols[coin.symbol] || '●'}</span>
                  <span>{coin.name}</span>
                </div>
              ))}
            </div>
          )}
          <p className="text-sm text-text-muted mt-4">
            Powered by CoinPay • Secure • Private • PayPal accepted • No credit card required
          </p>
        </div>

        {/* FAQ */}
        <div className="max-w-2xl mx-auto">
          <h3 className="text-lg font-semibold text-text-primary mb-6 text-center">
            Frequently Asked Questions
          </h3>
          <div className="space-y-4">
            <div className="rounded-lg border border-border-subtle bg-bg-secondary p-4">
              <h4 className="font-medium text-text-primary mb-2">
                How does the free trial work?
              </h4>
              <p className="text-sm text-text-secondary">
                Sign up and get full access to all premium features for 3 days. No credit card required.
                After the trial ends, you&apos;ll need to subscribe to continue using the service.
              </p>
            </div>
            <div className="rounded-lg border border-border-subtle bg-bg-secondary p-4">
              <h4 className="font-medium text-text-primary mb-2">
                Can I cancel anytime?
              </h4>
              <p className="text-sm text-text-secondary">
                Yes! You can cancel your subscription at any time. Your access will continue until the end of your billing period.
              </p>
            </div>
            <div className="rounded-lg border border-border-subtle bg-bg-secondary p-4">
              <h4 className="font-medium text-text-primary mb-2">
                What payment methods do you accept?
              </h4>
              <p className="text-sm text-text-secondary">
                We accept {coins.length > 0 ? coins.map(c => c.name).join(', ') : 'various cryptocurrencies'} and PayPal through our secure payment partner CoinPay.
              </p>
            </div>
            <div className="rounded-lg border border-border-subtle bg-bg-secondary p-4">
              <h4 className="font-medium text-text-primary mb-2">
                How does the Family plan work?
              </h4>
              <p className="text-sm text-text-secondary">
                The Family plan allows you to invite up to 10 family members via email. Each member gets their own profile and can stream independently.
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* Payment Modal */}
      {selectedPlan && !selectedPlan.isTrial ? <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-bg-primary rounded-2xl border border-border-subtle max-w-md w-full p-6">
            <div className="flex justify-between items-center mb-6">
              <h3 className="text-xl font-semibold text-text-primary">
                Subscribe to {selectedPlan.name}
              </h3>
              <button
                onClick={closeModal}
                className="text-text-muted hover:text-text-primary"
              >
                ✕
              </button>
            </div>

            <div className="mb-6">
              <p className="text-text-secondary mb-4">
                {selectedPlan.price}/{selectedPlan.period}
              </p>

              <p className="text-sm text-text-muted">
                Pay with any supported coin (BTC, ETH, SOL, USDC, USDT and more) or PayPal on the next page.
              </p>
            </div>

            {error ? <div className="mb-4 p-3 rounded-lg bg-status-error/10 border border-status-error text-status-error text-sm">
                {error}
              </div> : null}

            <button
              onClick={handlePayment}
              disabled={isLoading}
              className={cn(
                'w-full rounded-lg py-3 font-medium transition-colors',
                'bg-accent-primary text-white hover:bg-accent-primary/90',
                'disabled:opacity-50 disabled:cursor-not-allowed'
              )}
            >
              {isLoading ? 'Processing...' : 'Continue to checkout'}
            </button>

            <p className="text-xs text-text-muted text-center mt-4">
              You will be redirected to CoinPay to complete your payment securely.
            </p>
          </div>
        </div> : null}
    </MainLayout>
  );
}
