// One-tap scenarios per example. The first comes from the test fixtures at build time;
// these follow it. `input` patches the fixture input, `judge` replaces the simulated answers.
import type { MockAnswer, MockProbeEntry } from "../src/adapters/mock.js";

export interface ScenarioSpec {
  label: string;
  input: Record<string, unknown>;
  judge: Record<string, Record<string, MockAnswer>>;
  probe?: Record<string, MockProbeEntry>;
}

const bool = (p: number): MockAnswer => ({ type: "bool", p });

// Tiny inline illustrations, so claim scenarios show real thumbnails without any network request.
const svg = (body: string) => ({ data: btoa(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">`
  + `<rect width="64" height="64" fill="#F2F1ED"/>${body}</svg>`), mimeType: "image/svg+xml" });
const CRACKED_LAMP = { ...svg(`<path d="M20 12h24l7 18H13z" fill="#3B5BDB"/><rect x="30" y="30" width="4" height="14" fill="#3F3F46"/>`
  + `<path d="M18 44h28l3 8H15z" fill="#D9D8D3"/><path d="M33 44l-3 4 4 2-3 2" fill="none" stroke="#D6286E" stroke-width="2"/>`),
  filename: "lamp-base.svg" };
const INTACT_LAMP = { ...svg(`<path d="M20 12h24l7 18H13z" fill="#3B5BDB"/><rect x="30" y="30" width="4" height="14" fill="#3F3F46"/>`
  + `<path d="M18 44h28l3 8H15z" fill="#D9D8D3"/>`), filename: "lamp-whole.svg" };
const SCRATCHED_TABLE = { ...svg(`<rect x="8" y="22" width="48" height="8" rx="2" fill="#0F766E"/><rect x="12" y="30" width="4" height="22" fill="#3F3F46"/>`
  + `<rect x="48" y="30" width="4" height="22" fill="#3F3F46"/><path d="M16 25l14 2M34 24l8 3" stroke="#F2F1ED" stroke-width="1.5"/>`),
  filename: "table-top.svg" };

export const FIXTURE_LABELS: Record<string, string> = {
  completion: "Independent review",
  "web-watch": "Quiet first poll (suspends)",
  pager: "EU checkout outage",
  inbox: "Courier waiting",
  pr: "Tiny tested fix",
  support: "Cracked mug refund",
  claim: "Cracked lamp, attached photo",
};

export const EVENT_PRESETS: Record<string, Record<string, unknown>> = {
  "web-watch": {
    monitor_batch: {
      items: [{
        url: "https://status.example.test/releases/2-0",
        title: "v2.0 general availability",
        snippet: "Version 2.0 is now generally available across all production regions.",
        seen_at: "2027-01-05T14:00:00Z",
      }],
      next_cursor: "cursor-2027-01-05",
    },
  },
};

export const MORE_SCENARIOS: Record<string, ScenarioSpec[]> = {
  claim: [
    { label: "Uploaded photo", input: { damage_photo: CRACKED_LAMP },
      judge: { evidence: { damage_shown: bool(0.95), item_on_invoice: bool(0.93), looks_altered: bool(0.04) } } },
    { label: "Photo still missing", input: { damage_photo: null, claim_cents: 4200 },
      judge: { evidence: { damage_shown: bool(0.9), item_on_invoice: bool(0.9), looks_altered: bool(0.05) } } },
  ],
  completion: [
    { label: "Review on an older commit", input: { change: { head: "cd34", green: true, summary: "Retry reminder delivery." } }, judge: {} },
    { label: "Confident family conflict", input: {}, judge: { independence: { different_family: bool(0.03), substantive: bool(0.52) } } },
    { label: "Uncertain evidence", input: {}, judge: { independence: { different_family: bool(0.98), substantive: bool(0.52) } } },
    { label: "No linked change", input: { change: null }, judge: {} },
  ],
  "web-watch": [
    {
      label: "Evidence arrives on poll",
      input: {},
      probe: {
        fetch: {
          value: {
            items: [{
              url: "https://status.example.test/releases/2-0",
              title: "Release 2.0 is live",
              snippet: "The 2.0 release is now live for all accounts.",
              seen_at: "2027-01-04T09:15:00Z",
            }],
            next_cursor: "cursor-2027-01-04",
          },
          usage: { cost: 0.002 },
        },
      },
      judge: { assess: { matched: bool(0.95) } },
    },
    {
      label: "Transient source timeout",
      input: {},
      probe: { fetch: { status: "error", code: "timeout", retryable: true } },
      judge: { assess: { matched: bool(0.94) } },
    },
    {
      label: "Fatal probe error",
      input: {},
      probe: { fetch: { status: "error", code: "unsupported", retryable: false } },
      judge: { assess: { matched: bool(0.94) } },
    },
  ],
  pager: [
    { label: "Old deploy (tier 1)", input: { deploy_age_min: 240 },
      judge: { read_alert: { security: bool(0.02), data_loss: bool(0.04), customers_hit: bool(0.97), flapping: bool(0.03) } } },
    { label: "Flapping check",
      input: { alert: "disk-usage check on cache-07 flipped OK → WARN → OK 14 times in the last hour. No user-facing errors.",
        tier: 3, deploy_age_min: 600 },
      judge: { read_alert: { security: bool(0.01), data_loss: bool(0.03), customers_hit: bool(0.04), flapping: bool(0.93) } } },
  ],
  inbox: [
    { label: "No-reply newsletter",
      input: { sender: "no-reply@weekly.example.test", vip_sender: false, automated: true, recipient_is_direct: false,
        subject: "Your weekly product digest", excerpt: "Five new integrations, a pricing update, and this week's community picks." },
      judge: { classify_message: { urgency: { type: "score", probabilities: { 0: 0.9, 1: 0.08, 2: 0.02 } },
        action_needed: bool(0.05), reply_expected: bool(0.02) } } },
    { label: "Notes to skim",
      input: { sender: "sam@example.test", vip_sender: false, automated: false, recipient_is_direct: true,
        subject: "Notes from Tuesday's planning sync",
        excerpt: "Sharing the notes for the record. Let me know if I missed anything when you get a chance." },
      judge: { classify_message: { urgency: { type: "score", probabilities: { 0: 0.62, 1: 0.33, 2: 0.05 } },
        action_needed: bool(0.12), reply_expected: bool(0.78) } } },
  ],
  pr: [
    { label: "Touches auth",
      input: { changed_paths: ["auth/session.ts", "test/auth/session.test.ts"], lines_changed: 48, touches_auth: true,
        summary: "Shortens the session refresh window from 60 to 15 minutes.",
        test_summary: "Updates the session expiry tests for the new window." },
      judge: { evaluate_change: { breaking_risk: bool(0.2), test_adequacy: { type: "choice", probabilities: { adequate: 0.8, missing: 0.2 } } } } },
    { label: "Untested refactor",
      input: { changed_paths: ["src/export/csv.ts"], lines_changed: 180,
        summary: "Rewrites the CSV export to stream rows instead of buffering the whole file.",
        test_summary: "No new tests. The existing snapshot was regenerated." },
      judge: { evaluate_change: { breaking_risk: bool(0.12), test_adequacy: { type: "choice", probabilities: { adequate: 0.12, missing: 0.88 } } } } },
  ],
  support: [
    { label: "Unrecognized charge",
      input: { message: "There's an $89 charge from you on my card and I never signed up for anything. Please look into this.",
        refund_eligible: false, charge_cents: 8900, active_subscription: false },
      judge: { ticket: { unauthorized: bool(0.96), wants_person: bool(0.05), legal_threat: bool(0.03),
        wants_refund: bool(0.85), wants_cancel: bool(0.04), open_to_offer: bool(0.02) } } },
    { label: "Cancel unless cheaper",
      input: { message: "I'd like to cancel my plan, it's gotten too pricey. Unless there's a cheaper option I could switch to?",
        refund_eligible: false, charge_cents: null, active_subscription: true },
      judge: { ticket: { unauthorized: bool(0.02), wants_person: bool(0.04), legal_threat: bool(0.01),
        wants_refund: bool(0.06), wants_cancel: bool(0.95), open_to_offer: bool(0.88) } } },
  ],
};

// Extra realistic pools used by the Randomize button so every branch (including guards & uncertain) is reachable.
export const RANDOM_POOLS: Record<string, ScenarioSpec[]> = {
  claim: [
    { label: "Lapsed policy", input: { policy_active: false, damage_photo: CRACKED_LAMP },
      judge: { evidence: { damage_shown: bool(0.95), item_on_invoice: bool(0.93), looks_altered: bool(0.04) } } },
    { label: "No visible damage",
      input: { description: "My lamp stopped working after a week and the base looks broken.", damage_photo: INTACT_LAMP },
      judge: { evidence: { damage_shown: bool(0.06), item_on_invoice: bool(0.91), looks_altered: bool(0.05) } } },
    { label: "Reused receipt",
      input: { description: "The oak side table arrived deeply scratched across the top.", damage_photo: SCRATCHED_TABLE, claim_cents: 32000 },
      judge: { evidence: { damage_shown: bool(0.88), item_on_invoice: bool(0.9), looks_altered: bool(0.91) } } },
    { label: "Large claim",
      input: { description: "The oak dining table arrived with a split leg.", damage_photo: SCRATCHED_TABLE, claim_cents: 189000 },
      judge: { evidence: { damage_shown: bool(0.96), item_on_invoice: bool(0.94), looks_altered: bool(0.03) } } },
    { label: "Blurry evidence", input: { damage_photo: CRACKED_LAMP },
      judge: { evidence: { damage_shown: bool(0.58), item_on_invoice: bool(0.81), looks_altered: bool(0.12) } } },
  ],
  pager: [
    { label: "Credential leak",
      input: { alert: "auth-gateway: unusual burst of 401s followed by valid admin tokens from 198.51.100.42.", tier: 1, deploy_age_min: 190 },
      judge: { read_alert: { security: bool(0.94), data_loss: bool(0.18), customers_hit: bool(0.35), flapping: bool(0.02) } } },
    { label: "Replication lag",
      input: { alert: "postgres-primary WAL archive failing; 14% of writes unacknowledged on shard-03.", tier: 1, deploy_age_min: 85 },
      judge: { read_alert: { security: bool(0.03), data_loss: bool(0.95), customers_hit: bool(0.88), flapping: bool(0.01) } } },
    { label: "Fresh deploy spike",
      input: { alert: "search-api error rate jumped to 9.4% right after release v2.41.0; mobile search returning 502.", tier: 2, deploy_age_min: 9 },
      judge: { read_alert: { security: bool(0.01), data_loss: bool(0.03), customers_hit: bool(0.96), flapping: bool(0.02) } } },
    { label: "Uncertain spike",
      input: { alert: "worker-queue latency elevated 2.3x on us-east; unclear if synthetic probe or live traffic.", tier: 2, deploy_age_min: 45 },
      judge: { read_alert: { security: bool(0.04), data_loss: bool(0.06), customers_hit: bool(0.56), flapping: bool(0.48) } } },
    { label: "Low-priority warning",
      input: { alert: "staging-cron-sync took 42s (threshold 30s). Completed cleanly with zero failed jobs.", tier: 3, deploy_age_min: 420 },
      judge: { read_alert: { security: bool(0.01), data_loss: bool(0.02), customers_hit: bool(0.03), flapping: bool(0.12) } } },
  ],
  inbox: [
    { label: "VIP direct ping",
      input: { sender: "maya@founder.example.test", vip_sender: true, automated: false, recipient_is_direct: true,
        subject: "Quick call before the 3pm board check-in?", excerpt: "Two numbers in the deck don't match—got 5 minutes?" },
      judge: { classify_message: { urgency: { type: "score", probabilities: { 0: 0.04, 1: 0.16, 2: 0.80 } },
        action_needed: bool(0.92), reply_expected: bool(0.96) } } },
    { label: "Tax filing deadline",
      input: { sender: "cpa@firm.example.test", vip_sender: false, automated: false, recipient_is_direct: true,
        subject: "Signature needed by 5pm today for Delaware filing", excerpt: "Please sign the attached form before 5pm PT so we don't miss the window." },
      judge: { classify_message: { urgency: { type: "score", probabilities: { 0: 0.02, 1: 0.14, 2: 0.84 } },
        action_needed: bool(0.97), reply_expected: bool(0.88) } } },
    { label: "Ambiguous forward",
      input: { sender: "alex@partner.example.test", vip_sender: false, automated: false, recipient_is_direct: false,
        subject: "Fwd: Q1 roadmap thoughts", excerpt: "Looping you in—curious if anything here jumps out, no rush unless you disagree." },
      judge: { classify_message: { urgency: { type: "score", probabilities: { 0: 0.44, 1: 0.41, 2: 0.15 } },
        action_needed: bool(0.47), reply_expected: bool(0.53) } } },
    { label: "Receipts archive",
      input: { sender: "billing@cloud.example.test", vip_sender: false, automated: true, recipient_is_direct: true,
        subject: "Your November invoice ($14.20) is paid", excerpt: "No action needed. Your card ending in 4242 was charged automatically." },
      judge: { classify_message: { urgency: { type: "score", probabilities: { 0: 0.94, 1: 0.05, 2: 0.01 } },
        action_needed: bool(0.03), reply_expected: bool(0.02) } } },
  ],
  pr: [
    { label: "Schema migration",
      input: { changed_paths: ["db/migrations/20261203_add_index.sql"], lines_changed: 28, touches_auth: false, has_migration: true,
        summary: "Adds concurrent index on events(org_id, created_at).", test_summary: "Verified on staging snapshot." },
      judge: { evaluate_change: { breaking_risk: bool(0.15), test_adequacy: { type: "choice", probabilities: { adequate: 0.85, missing: 0.15 } } } } },
    { label: "Huge 620-line PR",
      input: { changed_paths: ["src/editor/canvas.ts", "src/editor/toolbar.ts"], lines_changed: 620, touches_auth: false, has_migration: false,
        summary: "Replaces layout engine with constraint solver.", test_summary: "Added 24 layout unit tests." },
      judge: { evaluate_change: { breaking_risk: bool(0.22), test_adequacy: { type: "choice", probabilities: { adequate: 0.86, missing: 0.14 } } } } },
    { label: "Breaking API change",
      input: { changed_paths: ["src/api/webhooks.ts"], lines_changed: 34, touches_auth: false, has_migration: false,
        summary: "Renames webhook payload key from event_id to id.", test_summary: "Updated webhook unit tests for the new key." },
      judge: { evaluate_change: { breaking_risk: bool(0.91), test_adequacy: { type: "choice", probabilities: { adequate: 0.82, missing: 0.18 } } } } },
    { label: "Clean 18-line bugfix",
      input: { changed_paths: ["src/format/date.ts", "test/format/date.test.ts"], lines_changed: 18, touches_auth: false, has_migration: false,
        summary: "Fixes UTC offset sign for half-hour timezones.", test_summary: "Adds regression cases for IST (+05:30) and NST (-03:30)." },
      judge: { evaluate_change: { breaking_risk: bool(0.04), test_adequacy: { type: "choice", probabilities: { adequate: 0.94, missing: 0.06 } } } } },
    { label: "Borderline coverage",
      input: { changed_paths: ["src/billing/prorate.ts"], lines_changed: 44, touches_auth: false, has_migration: false,
        summary: "Adjusts mid-cycle downgrade rounding to nearest cent.", test_summary: "Manually checked two invoices locally." },
      judge: { evaluate_change: { breaking_risk: bool(0.45), test_adequacy: { type: "choice", probabilities: { adequate: 0.54, missing: 0.46 } } } } },
  ],
  support: [
    { label: "Legal threat",
      input: { message: "If this billing error isn't reversed by Friday, my attorney will file a formal dispute with the AG.",
        refund_eligible: true, charge_cents: 4900, active_subscription: true },
      judge: { ticket: { unauthorized: bool(0.08), wants_person: bool(0.84), legal_threat: bool(0.95),
        wants_refund: bool(0.92), wants_cancel: bool(0.35), open_to_offer: bool(0.02) } } },
    { label: "Large refund review",
      input: { message: "We accidentally renewed the annual team plan yesterday ($480) and meant to pause it. Can we get a refund?",
        refund_eligible: true, charge_cents: 48000, active_subscription: true },
      judge: { ticket: { unauthorized: bool(0.03), wants_person: bool(0.12), legal_threat: bool(0.01),
        wants_refund: bool(0.96), wants_cancel: bool(0.75), open_to_offer: bool(0.08) } } },
    { label: "How-to question",
      input: { message: "Quick question: how do I export my invoice history as CSV for our bookkeeper?",
        refund_eligible: false, charge_cents: null, active_subscription: true },
      judge: { ticket: { unauthorized: bool(0.01), wants_person: bool(0.04), legal_threat: bool(0.01),
        wants_refund: bool(0.02), wants_cancel: bool(0.02), open_to_offer: bool(0.01) } } },
    { label: "Small damaged order",
      input: { message: "The tote bag arrived with a ripped seam ($18.50). Can you just refund it?",
        refund_eligible: true, charge_cents: 1850, active_subscription: false },
      judge: { ticket: { unauthorized: bool(0.02), wants_person: bool(0.05), legal_threat: bool(0.01),
        wants_refund: bool(0.97), wants_cancel: bool(0.02), open_to_offer: bool(0.02) } } },
    { label: "Ambiguous anger",
      input: { message: "This whole experience has been exhausting and nothing makes sense anymore.",
        refund_eligible: true, charge_cents: 1900, active_subscription: true },
      judge: { ticket: { unauthorized: bool(0.18), wants_person: bool(0.55), legal_threat: bool(0.12),
        wants_refund: bool(0.46), wants_cancel: bool(0.52), open_to_offer: bool(0.30) } } },
  ],
};
