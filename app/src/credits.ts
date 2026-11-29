import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { transaction } from "./db.js";
import { UUID } from "./http.js";
import { ArenaError } from "./room-state.js";

export const TOP_UP_CENTS = [2500, 5000, 10000] as const;
const MICROS_PER_CENT = 10_000;
type Query = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

export function configuredSecret(name: string): string | undefined {
  const file = process.env[name + "_FILE"];
  return (file ? readFileSync(file, "utf8") : process.env[name])?.trim() || undefined;
}

export async function balanceMicros(db: Query, owner: string): Promise<number> {
  const { rows } = await db.query<{ balance: string }>(`
    SELECT (
      COALESCE((SELECT SUM(GREATEST(t.cents - GREATEST(COALESCE(r.refunded_cents, 0), COALESCE(r.disputed_cents, 0)), 0))
        FROM arena.credit_topups t LEFT JOIN arena.credit_reversals r USING (payment_intent)
        WHERE t.owner_id = $1 AND t.paid_at IS NOT NULL), 0) * $2::bigint
      - COALESCE((SELECT SUM(spent_micros::bigint + reserved_micros)
        FROM arena.practice_games WHERE owner_id = $1 AND (spent_micros > 0 OR reserved_micros > 0)), 0)
    )::text AS balance`, [owner, MICROS_PER_CENT]);
  return Number(rows[0].balance);
}

export async function lockCreditOwner(client: pg.PoolClient, owner: string): Promise<void> {
  await client.query("SELECT id FROM arena.owners WHERE id = $1 FOR UPDATE", [owner]);
}

type Checkout = { id: string; url: string };
type CheckoutApi = (fields: URLSearchParams, key: string, reference: string) => Promise<Checkout>;

async function stripeCheckout(fields: URLSearchParams, key: string, reference: string): Promise<Checkout> {
  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST", body: fields, redirect: "error", signal: AbortSignal.timeout(6_000),
    headers: { authorization: "Bearer " + key, "idempotency-key": "tractor-credit-" + reference,
      "stripe-version": "2025-03-31.basil" },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ArenaError(502, "Stripe checkout is temporarily unavailable.");
  }
  return await response.json() as Checkout;
}

export function verifyStripeEvent(raw: Buffer, signature: string | undefined, secret: string, now = Date.now()) {
  const fields = signature?.split(",").map(field => field.trim().split("=")) ?? [];
  const timestamp = fields.find(([name]) => name === "t")?.[1];
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > 300_000) {
    throw new ArenaError(400, "Invalid Stripe signature.");
  }
  const expected = createHmac("sha256", secret).update(timestamp + ".").update(raw).digest();
  if (!fields.some(([name, value]) => name === "v1" && /^[a-f0-9]{64}$/.test(value ?? "") &&
      timingSafeEqual(Buffer.from(value, "hex"), expected))) {
    throw new ArenaError(400, "Invalid Stripe signature.");
  }
  try {
    return JSON.parse(raw.toString("utf8")) as {
      type?: string; livemode?: boolean; data?: { object?: Record<string, unknown> };
    };
  } catch {
    throw new ArenaError(400, "Invalid Stripe event.");
  }
}

export class Credits {
  constructor(private readonly pool: pg.Pool, private readonly origin: string,
    private readonly key?: string, private readonly signingSecret?: string,
    private readonly createSession: CheckoutApi = stripeCheckout) {}

  get enabled() {
    const live = Boolean(this.key && /^(?:sk|rk)_live_/.test(this.key));
    return Boolean(this.key && this.signingSecret && this.origin && (process.env.NODE_ENV !== "production" || live));
  }

  balance(owner: string) {
    return balanceMicros(this.pool, owner);
  }

  async checkout(owner: string, id: string, cents: number) {
    if (!this.enabled) throw new ArenaError(503, "Credit checkout is unavailable.");
    if (!TOP_UP_CENTS.some(amount => amount === cents)) throw new ArenaError(400, "Choose a listed top-up amount.");
    await transaction(this.pool, async client => {
      await lockCreditOwner(client, owner);
      const existing = await client.query<{ owner_id: string; cents: number; paid_at: Date | null }>(
        "SELECT owner_id, cents, paid_at FROM arena.credit_topups WHERE id = $1", [id]);
      const order = existing.rows[0];
      if (order) {
        if (order.owner_id !== owner || order.cents !== cents || order.paid_at) {
          throw new ArenaError(409, "Start a new checkout.");
        }
        return;
      }
      const { rowCount } = await client.query(`SELECT 1 FROM arena.credit_topups WHERE owner_id = $1
        AND created_at > clock_timestamp() - interval '1 hour' LIMIT 10`, [owner]);
      if (rowCount === 10) throw new ArenaError(429, "Too many checkouts. Try again later.");
      await client.query("INSERT INTO arena.credit_topups (id, owner_id, cents) VALUES ($1, $2, $3)", [id, owner, cents]);
    });

    const fields = new URLSearchParams({
      mode: "payment", success_url: this.origin + "/account?checkout=success", cancel_url: this.origin + "/account?checkout=canceled",
      client_reference_id: id, "metadata[arena_topup]": id, "payment_method_types[0]": "card",
      "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": String(cents),
      "line_items[0][price_data][product_data][name]": "Tractor Arena usage credits",
      "adaptive_pricing[enabled]": "false",
    });
    const session = await this.createSession(fields, this.key!, id);
    let url: URL;
    try { url = new URL(session.url); } catch { throw new ArenaError(502, "Invalid checkout response."); }
    if (!/^cs_(?:test|live)_[A-Za-z0-9]+$/.test(session.id) || url.origin !== "https://checkout.stripe.com") {
      throw new ArenaError(502, "Invalid checkout response.");
    }
    const stored = await this.pool.query(`UPDATE arena.credit_topups SET stripe_session = $2
      WHERE id = $1 AND (stripe_session IS NULL OR stripe_session = $2)`, [id, session.id]);
    if (!stored.rowCount) throw new ArenaError(409, "Start a new checkout.");
    return { url: url.href };
  }

  async webhook(raw: Buffer, signature?: string): Promise<void> {
    if (!this.enabled) throw new ArenaError(404, "Checkout unavailable.");
    const event = verifyStripeEvent(raw, signature, this.signingSecret!);
    const object = event?.data?.object;
    if (!object || event.livemode !== /^(?:sk|rk)_live_/.test(this.key!)) {
      throw new ArenaError(400, "Invalid Stripe event mode.");
    }
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      await this.fulfill(object);
    } else if (event.type === "charge.refunded" || event.type === "charge.dispute.created" || event.type === "charge.dispute.closed") {
      await this.reverse(event.type, object);
    }
  }

  private async fulfill(session: Record<string, unknown>) {
    const id = session.client_reference_id;
    const metadata = session.metadata as { arena_topup?: unknown } | undefined;
    if (typeof id !== "string" || !UUID.test(id) || metadata?.arena_topup !== id || session.payment_status !== "paid" ||
        session.currency !== "usd" || session.mode !== "payment" || typeof session.id !== "string" ||
        !/^cs_(?:test|live)_[A-Za-z0-9]+$/.test(session.id) ||
        typeof session.payment_intent !== "string" || !/^pi_[A-Za-z0-9]+$/.test(session.payment_intent)) return;
    await transaction(this.pool, async client => {
      const { rows: [entry] } = await client.query<{ owner_id: string }>(
        "SELECT owner_id FROM arena.credit_topups WHERE id = $1", [id]);
      if (!entry) return;
      await lockCreditOwner(client, entry.owner_id);
      await client.query(`UPDATE arena.credit_topups SET stripe_session = $2, payment_intent = $3, paid_at = clock_timestamp()
        WHERE id = $1 AND cents = $4 AND paid_at IS NULL AND (stripe_session IS NULL OR stripe_session = $2)`,
      [id, session.id, session.payment_intent, Number.isInteger(session.amount_total) ? session.amount_total : null]);
    });
  }

  private async reverse(type: string, object: Record<string, unknown>) {
    const intent = object.payment_intent;
    const cents = Number(type === "charge.refunded" ? object.amount_refunded : object.amount);
    if (typeof intent !== "string" || !/^pi_[A-Za-z0-9]+$/.test(intent) || object.currency !== "usd" ||
        !Number.isInteger(cents) || cents < 0 || cents > 2_147_483_647) return;
    await transaction(this.pool, async client => {
      const { rows: [entry] } = await client.query<{ owner_id: string }>(
        "SELECT owner_id FROM arena.credit_topups WHERE payment_intent = $1", [intent]);
      if (entry) await lockCreditOwner(client, entry.owner_id);
      if (type === "charge.refunded") {
        await client.query(`INSERT INTO arena.credit_reversals (payment_intent, refunded_cents) VALUES ($1, $2)
          ON CONFLICT (payment_intent) DO UPDATE SET refunded_cents = GREATEST(credit_reversals.refunded_cents, EXCLUDED.refunded_cents)`, [intent, cents]);
      } else {
        const closed = type === "charge.dispute.closed";
        await client.query(`INSERT INTO arena.credit_reversals (payment_intent, disputed_cents, dispute_closed) VALUES ($1, $2, $3)
          ON CONFLICT (payment_intent) DO UPDATE SET disputed_cents = CASE WHEN $3 OR NOT credit_reversals.dispute_closed
            THEN EXCLUDED.disputed_cents ELSE credit_reversals.disputed_cents END,
            dispute_closed = credit_reversals.dispute_closed OR $3`, [intent, closed && object.status === "won" ? 0 : cents, closed]);
      }
    });
  }
}
