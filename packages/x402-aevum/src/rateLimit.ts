/** In-memory token buckets: one global, one per payer. */

export interface BucketConfig {
  /** Burst size. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSecond: number;
}

export class TokenBucketLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly cfg: BucketConfig,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 50_000,
  ) {}

  /** Take one token for `key`; false when the bucket is empty. */
  take(key: string, cost = 1): boolean {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.evict(t);
      b = { tokens: this.cfg.capacity, at: t };
      this.buckets.set(key, b);
    } else {
      b.tokens = Math.min(this.cfg.capacity, b.tokens + ((t - b.at) / 1000) * this.cfg.refillPerSecond);
      b.at = t;
    }
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }

  private evict(t: number) {
    for (const [k, b] of this.buckets) {
      if (b.tokens + ((t - b.at) / 1000) * this.cfg.refillPerSecond >= this.cfg.capacity) this.buckets.delete(k);
    }
    if (this.buckets.size >= this.maxKeys) this.buckets.clear();
  }
}

export interface RateLimitConfig {
  global?: BucketConfig;
  perPayer?: BucketConfig;
}

export class PaymentRateLimiter {
  private readonly global?: TokenBucketLimiter;
  private readonly perPayer?: TokenBucketLimiter;
  constructor(cfg: RateLimitConfig = {}, now: () => number = Date.now) {
    if (cfg.global) this.global = new TokenBucketLimiter(cfg.global, now);
    if (cfg.perPayer) this.perPayer = new TokenBucketLimiter(cfg.perPayer, now);
  }

  /** Checks the payer bucket first so one noisy payer can't drain the global bucket. */
  allow(payer: string | undefined): boolean {
    if (this.perPayer && payer && !this.perPayer.take(payer.toLowerCase())) return false;
    if (this.global && !this.global.take("*")) return false;
    return true;
  }
}
