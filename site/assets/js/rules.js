// Pure validation rules shared by the browser, tools/sync-stats.mjs and tests.
// No DOM access here.

export const MIN_GROUP = 25;          // public groups need >= 25 profiles
export const MAX_GROUPS = 12;
export const MAX_CHANGE_RATIO = 0.5;  // reject a headline metric moving by more than 50 %

const HEADLINE = ["profiles", "companies", "countries", "industries"];
const SB_METRICS = ["profiles", "companies", "countries", "industries", "functions"];
const SB_DIMENSIONS = ["countries", "industries", "functions"];
const LABEL = /^[\p{L}][\p{L}\p{M} ,.()'’&/-]{0,79}$/u;

export const isCount = (value, minimum = 1) => Number.isSafeInteger(value) && value >= minimum;

export function parseDay(value, now = Date.now()) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return null;
  return parsed.getTime() > now ? null : parsed;
}

const sameKeys = (object, keys) =>
  object !== null && typeof object === "object" && !Array.isArray(object) &&
  Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));

export function validGroups(groups, total, profiles) {
  if (!Array.isArray(groups) || groups.length !== Math.min(total, MAX_GROUPS)) return false;
  return groups.every((entry, index) => Array.isArray(entry) && entry.length === 2 &&
    typeof entry[0] === "string" && LABEL.test(entry[0]) &&
    isCount(entry[1], MIN_GROUP) && entry[1] <= profiles &&
    (index === 0 || entry[1] <= groups[index - 1][1])) &&
    new Set(groups.map(([label]) => label)).size === groups.length;
}

// Validates the public ShadowBridge Global Reach snapshot (schemaVersion 1),
// with the same rules as the shadow-bridge.eu loader. Returns an error string or null.
export function checkSbSnapshot(snapshot, now = Date.now()) {
  if (!sameKeys(snapshot, ["asOf", "breakdowns", "schemaVersion", ...SB_METRICS])) return "unexpected keys";
  if (snapshot.schemaVersion !== 1) return "unsupported schemaVersion";
  if (!parseDay(snapshot.asOf, now)) return "invalid or future asOf";
  for (const key of SB_METRICS) {
    if (!isCount(snapshot[key], key === "industries" ? 0 : 1)) return `invalid ${key}`;
  }
  if (!sameKeys(snapshot.breakdowns, SB_DIMENSIONS)) return "unexpected breakdowns";
  for (const key of SB_DIMENSIONS) {
    if (!validGroups(snapshot.breakdowns[key], snapshot[key], snapshot.profiles)) return `invalid ${key} breakdown`;
  }
  if (snapshot.companies > snapshot.profiles) return "companies exceed profiles";
  return null;
}

// Optional separate aggregate for source-verified business opportunities.
// Not published by ShadowBridge yet; requires an OWNER decision (see README).
export function checkOpportunities(aggregate, now = Date.now()) {
  if (!sameKeys(aggregate, ["asOf", "opportunities", "schemaVersion"])) return "unexpected keys";
  if (aggregate.schemaVersion !== 1) return "unsupported schemaVersion";
  if (!parseDay(aggregate.asOf, now)) return "invalid or future asOf";
  if (!isCount(aggregate.opportunities, 0)) return "invalid opportunities";
  return null;
}

// Whitelists only the figures Entre Mundos displays (data minimisation).
export function toSiteStats(snapshot, opportunities = null) {
  const stats = {
    schemaVersion: 1,
    asOf: snapshot.asOf,
    profiles: snapshot.profiles,
    companies: snapshot.companies,
    countries: snapshot.countries,
    industries: snapshot.industries,
    breakdowns: {
      countries: snapshot.breakdowns.countries.map(([label, count]) => [label, count]),
      industries: snapshot.breakdowns.industries.map(([label, count]) => [label, count]),
    },
  };
  if (opportunities) {
    stats.opportunities = opportunities.opportunities;
    stats.opportunitiesAsOf = opportunities.asOf;
  }
  return stats;
}

// Validates the site's own data/stats.json, as read by the browser.
// Market presence tiers for the network map (approved aggregate): only a tier per
// market with at least MIN_GROUP profiles, computed in the catalogue database. No counts, no records.
export const MARKET_TIERS = { 1: 25, 2: 1000, 3: 10000, 4: 100000 };
export const tierOf = (count) => (count >= 100000 ? 4 : count >= 10000 ? 3 : count >= 1000 ? 2 : 1);
export function checkMarkets(data, now = Date.now()) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "markets: not an object";
  const keys = Object.keys(data).sort().join(",");
  if (keys !== "asOf,markets,minGroup,schemaVersion,tiers") return `markets: unexpected keys ${keys}`;
  if (data.schemaVersion !== 1) return "markets: schemaVersion";
  if (!parseDay(data.asOf, now)) return "markets: asOf";
  if (data.minGroup !== MIN_GROUP) return "markets: minGroup";
  if (!Array.isArray(data.markets) || data.markets.length > 80) return "markets: list";
  const seen = new Set();
  for (const entry of data.markets) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !LABEL.test(entry[0]) ||
      !Number.isInteger(entry[1]) || entry[1] < 1 || entry[1] > 4 || seen.has(entry[0])) return `markets: entry ${JSON.stringify(entry)}`;
    seen.add(entry[0]);
  }
  return null;
}

export function checkSiteStats(stats, now = Date.now()) {
  const base = ["asOf", "breakdowns", "schemaVersion", ...HEADLINE];
  const withOpportunities = [...base, "opportunities", "opportunitiesAsOf"];
  if (!sameKeys(stats, base) && !sameKeys(stats, withOpportunities)) return "unexpected keys";
  if (stats.schemaVersion !== 1) return "unsupported schemaVersion";
  if (!parseDay(stats.asOf, now)) return "invalid or future asOf";
  for (const key of HEADLINE) {
    if (!isCount(stats[key], key === "industries" ? 0 : 1)) return `invalid ${key}`;
  }
  if (!sameKeys(stats.breakdowns, ["countries", "industries"])) return "unexpected breakdowns";
  for (const key of ["countries", "industries"]) {
    if (!validGroups(stats.breakdowns[key], stats[key], stats.profiles)) return `invalid ${key} breakdown`;
  }
  if ("opportunities" in stats &&
    (!isCount(stats.opportunities, 0) || !parseDay(stats.opportunitiesAsOf, now))) return "invalid opportunities";
  return null;
}

// Guards the public figures against a broken upstream run.
export function checkChange(previous, next) {
  if (!previous) return null;
  if (next.asOf < previous.asOf) return "snapshot is older than the published one";
  for (const key of HEADLINE) {
    const before = previous[key];
    if (!before) continue;
    if (Math.abs(next[key] - before) / before > MAX_CHANGE_RATIO) return `${key} changed by more than 50 %`;
  }
  return null;
}

// ---- Site configuration (config/site.json) -------------------------------

const CONTACT_HOSTS = {
  whatsapp: ["wa.me", "api.whatsapp.com"],
  shadowbridge: ["shadow-bridge.eu"],
  b2b: ["b2b.shadow-bridge.eu"],
};
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

export function httpsUrl(value, hosts = null) {
  if (typeof value !== "string" || value.length > 600) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (hosts && !hosts.includes(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

// Returns the href for an enabled, valid contact channel, otherwise null (inactive).
export function contactHref(channel, entry) {
  if (!entry || entry.enabled !== true) return null;
  if (channel === "email") {
    return typeof entry.address === "string" && EMAIL.test(entry.address) ? `mailto:${entry.address}` : null;
  }
  const hosts = CONTACT_HOSTS[channel];
  if (!hosts) return null;
  const url = httpsUrl(entry.url, hosts);
  return url ? url.href : null;
}

// Session has no web link: an enabled entry with a valid Session account ID
// (66 hexadecimal characters starting with 05) is shown and copied, otherwise inactive.

// A partner promotion is live only after OWNER approval of the materials: status "live",
// ownerApproved true, an approval record signed by the OWNER with a date, and declared hosts.
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const PARTNER_CHANNELS = ["site", "b2b", "email"];
export function partnerLive(partner) {
  return Boolean(partner && partner.status === "live" && partner.ownerApproved === true &&
    typeof partner.approval?.by === "string" && /^OWNER\b/.test(partner.approval.by) &&
    DAY.test(partner.approval?.date || "") &&
    Array.isArray(partner.allowedHosts) && partner.allowedHosts.length > 0);
}

// Public promotion copy never mentions fees, commissions or cooperation terms.
// Demonstration display (OWNER decision 09.12.2026), before any individual link exists: the buttons open the partner's
// public pages (previewLinks) on declared hosts, never individual or affiliate links; the minimal buttons only, without an
// advertisement label, descriptions or declarations (OWNER 09.12.2026). Status "demo" with a dated OWNER approval.
export function partnerDemo(partner) {
  return Boolean(partner && partner.status === "demo" && partner.ownerApproved !== true &&
    typeof partner.approval?.by === "string" && /^OWNER\b/.test(partner.approval.by) &&
    DAY.test(partner.approval?.date || "") &&
    Array.isArray(partner.allowedHosts) && partner.allowedHosts.length > 0 &&
    Object.values(partner.links || {}).every((channels) => Object.values(channels || {}).every((v) => v === "")));
}
export function partnerDemoLink(partner, product) {
  if (!partnerDemo(partner) || !Array.isArray(partner.products) || !partner.products.includes(product)) return null;
  const url = httpsUrl(partner.previewLinks?.[product], partner.allowedHosts);
  return url ? url.href : null;
}

export const PROMO_TERMS = /\b(fees?|commissions?|compensat\w*|remunerat\w*|earn\w*|affiliate|revenue|referral bonus)\b/i;
export function promoCopyProblem(copy, products = []) {
  if (!copy || typeof copy !== "object") return null;
  const texts = [copy.label, copy.eyebrow, copy.title, copy.lead, copy.closing, copy.note, copy.disclosure, copy.b2b?.text, copy.b2b?.note, copy.email?.text, copy.email?.note,
    ...(Array.isArray(copy.benefits) ? copy.benefits.flatMap((b) => [b?.title, b?.text]) : []),
    ...products.flatMap((id) => [copy[id]?.tag, copy[id]?.title, copy[id]?.text, copy[id]?.cta, ...(Array.isArray(copy[id]?.points) ? copy[id].points : [])])];
  return texts.find((text) => typeof text === "string" && PROMO_TERMS.test(text)) || null;
}

// The individual (affiliate) link of one product for one channel, used exactly as supplied
// by the partner (never rewritten), or null while the partner or the link is not approved.
export function partnerLink(partner, product, channel = "site") {
  if (!partnerLive(partner) || !PARTNER_CHANNELS.includes(channel)) return null;
  if (!Array.isArray(partner.products) || !partner.products.includes(product)) return null;
  const url = httpsUrl(partner.links?.[product]?.[channel], partner.allowedHosts);
  return url ? url.href : null;
}

// Optional statistics on the existing self-hosted Umami. Off unless enabled with a website ID
// and the first-party tracker on the ShadowBridge statistics host.
export const STATS_HOSTS = ["stats.shadow-bridge.eu"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function statsConfig(config) {
  const umami = config?.analytics?.umami;
  if (!umami || umami.enabled !== true || !UUID.test(umami.websiteId || "")) return null;
  const src = httpsUrl(umami.src, STATS_HOSTS);
  if (!src || !src.pathname.endsWith(".js")) return null;
  const domains = Array.isArray(umami.domains) ? umami.domains.filter((d) => /^[a-z0-9.-]{3,80}$/.test(d)) : [];
  return { src: src.href, origin: src.origin, websiteId: umami.websiteId, domains };
}

// Adds the configured UTM tags to outbound ShadowBridge/B2B links. An inbound campaign tag
// (for example from an e-mail campaign) is passed on as utm_campaign when the config has none.
// Private review (the same two-step path as on the B2B Market). Requests reach the one shared ShadowBridge OWNER
// queue; this site has no backend of its own and stores nothing.
// - Hand-off (config.privateReview.handoff, used when set): the primary action opens the ShadowBridge review page,
//   which owns the form, consent, the privacy policy link and the open/closed state reported by its own server.
// - Inline form (kept for a future cross-origin endpoint, used only without a hand-off): it collects data only when
//   config.privateReview.intake is "open" with an https endpoint on the Market host and an approved privacy policy
//   URL; otherwise it stays a non-collecting preview, exactly like the Market while its intake is closed.
export const REVIEW_HOSTS = ["b2b.shadow-bridge.eu"];
export const PRIVACY_HOSTS = ["entremundos.my", "shadow-bridge.eu", "b2b.shadow-bridge.eu"];
export function reviewConfig(config) {
  const review = config?.privateReview;
  if (!review || review.intake !== "open") return null;
  const endpoint = httpsUrl(review.endpoint, REVIEW_HOSTS);
  const privacy = httpsUrl(review.privacyUrl, PRIVACY_HOSTS);
  if (!endpoint || !/^\/api\//.test(endpoint.pathname) || endpoint.search || !privacy) return null;
  return { endpoint: endpoint.href, origin: endpoint.origin, privacyUrl: privacy.href };
}

// Only the exact ShadowBridge review page, tagged with this site as the source, is accepted for the hand-off.
export const REVIEW_HANDOFF_HOSTS = ["shadow-bridge.eu"];
export function reviewHandoff(config) {
  const url = httpsUrl(config?.privateReview?.handoff, REVIEW_HANDOFF_HOSTS);
  if (!url || url.port || url.hash || url.pathname !== "/review/") return null;
  if ([...url.searchParams.keys()].join() !== "source" || url.searchParams.get("source") !== "entremundos") return null;
  return url.href;
}

export function withCampaign(href, campaign, inbound = null) {
  const url = httpsUrl(href);
  if (!url || !campaign || typeof campaign !== "object") return href;
  const tags = { ...campaign };
  if (!tags.utm_campaign && typeof inbound === "string") tags.utm_campaign = inbound;
  for (const [key, value] of Object.entries(tags)) {
    if (/^utm_(source|medium|campaign|content)$/.test(key) && typeof value === "string" &&
      /^[a-z0-9_-]{1,40}$/.test(value) && !url.searchParams.has(key)) {
      url.searchParams.set(key, value);
    }
  }
  return url.href;
}
