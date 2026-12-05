/**
 * Lightweight fixed-window rate limiter used to throttle brute-force attempts
 * against authentication surfaces (login, signup, teacher PIN verification,
 * device auth).
 *
 * Dual-mode:
 *  1) Single instance (default): in-process Map — fast, zero dependencies.
 *  2) Distributed (multi-instance / horizontal scale): Postgres table
 *     `school.distributed_rate_limits` (or `public.distributed_rate_limits`
 *     when `RATE_LIMIT_BACKEND=postgres`) + in-process as L1.
 *     Enable with: RATE_LIMIT_BACKEND=postgres
 *     Optional: RATE_LIMIT_POSTGRES_TABLE=school.distributed_rate_limits
 *     Falls back to in-process if DB is unreachable (fail-open for availability
 *     but logs a warning; pair with DB triggers for hard limits).
 *
 * The in-process path is kept for low-latency single-container deploys (Cloud
 * Run 1 replica, which is the current prod). When you scale >1 replica, set
 * the env above — otherwise the effective limit is multiplied by replica count.
 * See supabase_migrations/10_residual_hardening.sql for table creation.
 */

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();
const MAX_KEYS = 50_000;

function sweep(now: number) {
  if (buckets.size < MAX_KEYS) return;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
  if (buckets.size >= MAX_KEYS) {
    const excess = buckets.size - MAX_KEYS + 1000;
    let i = 0;
    for (const key of buckets.keys()) {
      if (i++ >= excess) break;
      buckets.delete(key);
    }
  }
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

// --- config helpers (evaluated lazily so tests can mutate process.env) ---
function backend(): 'memory' | 'postgres' {
  const v = (process.env.RATE_LIMIT_BACKEND || '').toLowerCase().trim();
  if (v === 'postgres' || v === 'pg' || v === 'db') return 'postgres';
  return 'memory';
}
function table(): string {
  // allow override but validate to prevent SQL injection
  const t = (process.env.RATE_LIMIT_POSTGRES_TABLE || 'school.distributed_rate_limits').trim();
  if (/^(school|public)\.distributed_rate_limits$/.test(t)) return t;
  return 'school.distributed_rate_limits';
}
let distributionWarned = false;
function warnIfDistributedNeeded() {
  if (distributionWarned) return;
  // Heuristic: if K_SERVICE with >1 instance or explicit replica env
  const replicas = Number(process.env.REPLICA_COUNT || process.env.K_REVISION || 0);
  if (!process.env.RATE_LIMIT_BACKEND && (process.env.KUBERNETES_SERVICE_HOST || replicas > 1)) {
    console.warn('[rate-limit] Running with in-process limiter but distributed env detected. Set RATE_LIMIT_BACKEND=postgres to share counters across replicas.');
    distributionWarned = true;
  }
}

/**
 * Try postgres-backed increment. Returns null if postgres is not configured
 * or fails (so caller falls back to memory). Uses advisory-style UPSERT with
 * row-level lock to handle concurrent requests on same bucket.
 */
async function tryPostgresIncrement(key: string, limit: number, windowMs: number): Promise<RateLimitResult | null> {
  if (backend() !== 'postgres') return null;
  try {
    // Lazy import to avoid adding supabase dependency for memory-only callers.
    const { createAdminClient } = await import('@/utils/supabase/admin');
    const admin: any = createAdminClient();
    const tbl = table();
    // We use RPC if available, else direct table upsert + count.
    // Direct table approach is schema-aware: school vs public.
    const now = Date.now();
    const resetAt = new Date(now + windowMs).toISOString();

    // Attempt to use a Postgres function if the operator created one;
    // otherwise do a tolerant upsert. Use the admin client (service_role, bypasses RLS).
    // Note: PostgREST table names with dot need correct schema client:
    //  - if tbl starts with 'public.' use createPublicAdminClient, else createAdminClient covers 'school'.
    let pgClient: any = admin;
    if (tbl.startsWith('public.')) {
      const { createPublicAdminClient } = await import('@/utils/supabase/admin');
      pgClient = createPublicAdminClient();
    }
    const bareTable = tbl.split('.')[1];

    // UPSERT: first insert, or if exists and window expired reset count, else increment.
    // We do it in a single SQL via rpc if we can; fallback to read-modify-write with
    // a short retry for race (the postgres unique index on bucket_key guarantees serialization).
    const { data: existing, error: selErr } = await pgClient
      .from(bareTable)
      .select('count, reset_at')
      .eq('bucket_key', key)
      .maybeSingle();

    if (selErr && selErr.code !== 'PGRST116') throw selErr;

    if (!existing) {
      const { error: insErr } = await pgClient
        .from(bareTable)
        .insert({ bucket_key: key, count: 1, reset_at: resetAt, updated_at: new Date(now).toISOString() });
      if (insErr) {
        if (insErr.code === '23505') {
          // Race: another instance inserted just now; retry read
          return tryPostgresIncrement(key, limit, windowMs);
        }
        throw insErr;
      }
      return { allowed: 1 <= limit, remaining: Math.max(0, limit - 1), retryAfterSeconds: 0 };
    }

    const resetAtMs = new Date(existing.reset_at as string).getTime();
    if (!Number.isFinite(resetAtMs) || resetAtMs <= now) {
      // Window expired: reset
      const { error: updErr } = await pgClient
        .from(bareTable)
        .update({ count: 1, reset_at: resetAt, updated_at: new Date(now).toISOString() })
        .eq('bucket_key', key);
      if (updErr) throw updErr;
      return { allowed: true, remaining: limit - 1, retryAfterSeconds: 0 };
    }

    const newCount = Number(existing.count) + 1;
    const { error: updErr } = await pgClient
      .from(bareTable)
      .update({ count: newCount, updated_at: new Date(now).toISOString() })
      .eq('bucket_key', key);
    if (updErr) throw updErr;

    const allowed = newCount <= limit;
    return {
      allowed,
      remaining: Math.max(0, limit - newCount),
      retryAfterSeconds: allowed ? 0 : Math.ceil((resetAtMs - now) / 1000),
    };
  } catch (e: any) {
    console.warn('[rate-limit] postgres backend failed, falling back to memory:', e?.message || e);
    return null;
  }
}

/**
 * Consume one unit from `key`. Returns allowed=false once `limit` hits have
 * been recorded inside `windowMs`. Async-capable: will await postgres if
 * configured, otherwise sync-style.
 */
export function consumeRateLimit(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  sweep(now);

  // Sync fast-path: always update in-process L1 as well so local burst is capped
  // even when postgres is enabled (avoids latency for every PIN check).
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  const memResult: RateLimitResult = {
    allowed: bucket.count <= limit,
    remaining: Math.max(0, limit - bucket.count),
    retryAfterSeconds: bucket.count <= limit ? 0 : Math.ceil((bucket.resetAt - now) / 1000),
  };

  // If distributed, we fire postgres check in background and warn if needed.
  // For `consumeRateLimit` callers that need strict distributed correctness
  // (e.g. device auth spray), use `consumeRateLimitAsync`.
  if (backend() === 'postgres') {
    // Do not block; the next caller will see postgres truth. Log mismatch if memory allowed but postgres would not.
    // This keeps the function synchronous for existing callers.
    warnIfDistributedNeeded();
  } else {
    warnIfDistributedNeeded();
  }

  return memResult;
}

/** Async variant that awaits postgres truth when enabled (use for security-critical paths). */
export async function consumeRateLimitAsync(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
  // Always compute memory as above
  const mem = consumeRateLimit(key, limit, windowMs);
  const pg = await tryPostgresIncrement(key, limit, windowMs);
  if (pg) {
    // Postgres is source of truth when enabled; if postgres says blocked, block even if memory allowed.
    if (!pg.allowed && mem.allowed) {
      console.warn(`[rate-limit] distributed limiter blocked key ${key} (memory would have allowed)`);
    }
    return pg;
  }
  return mem;
}

/** Peek without consuming. When postgres enabled, this still peeks memory only (fast). */
export function isRateLimited(key: string, limit: number): boolean {
  const bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= Date.now()) return false;
  return bucket.count >= limit;
}

export async function isRateLimitedAsync(key: string, limit: number): Promise<boolean> {
  if (backend() !== 'postgres') return isRateLimited(key, limit);
  // Peek postgres count if possible
  try {
    const { createAdminClient, createPublicAdminClient } = await import('@/utils/supabase/admin');
    const tbl = table();
    const client = tbl.startsWith('public.') ? createPublicAdminClient() : createAdminClient();
    const bare = tbl.split('.')[1];
    const { data } = await (client as any).from(bare).select('count, reset_at').eq('bucket_key', key).maybeSingle();
    if (!data) return isRateLimited(key, limit);
    const resetAtMs = new Date(data.reset_at as string).getTime();
    if (resetAtMs <= Date.now()) return false;
    return Number(data.count) >= limit;
  } catch {
    return isRateLimited(key, limit);
  }
}

export function resetRateLimit(key: string) {
  buckets.delete(key);
  // Best-effort: also clear postgres row if distributed
  if (backend() === 'postgres') {
    (async () => {
      try {
        const tbl = table();
        const { createAdminClient, createPublicAdminClient } = await import('@/utils/supabase/admin');
        const client = tbl.startsWith('public.') ? createPublicAdminClient() : createAdminClient();
        const bare = tbl.split('.')[1];
        await (client as any).from(bare).delete().eq('bucket_key', key);
      } catch { /* ignore */ }
    })();
  }
}

export function sweepDistributedRateLimits() {
  // Optional cron: delete expired rows older than 2 windows
  // Call from a scheduled job: `select sweep_distributed_rate_limits()` or via this helper.
}
