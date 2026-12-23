import { MAP_POINTS, MAP_SIZE } from "./map-points.js";
import { mountGlobe } from "./globe.js";
import { encode as encodeQr } from "./vendor/uqr.js";
import { initReview } from "./review.js";
import {
  checkMarkets, checkSiteStats, contactHref, httpsUrl, parseDay, partnerDemo, partnerDemoLink, partnerLink, partnerLive, statsConfig, tierOf, withCampaign,
} from "./rules.js";

const LOCALE = "en"; // OWNER decision 09.12.2026: the site is in English only.
const SVG_NS = "http://www.w3.org/2000/svg";
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const state = {
  dict: {},
  stats: null,
  markets: null,
  config: null,
  // Only the private preview build sets config.preview; the public site never shows drafts.
  preview: false,
  counted: false,
};


async function getJson(path) {
  const response = await fetch(path, {
    cache: "no-cache",
    credentials: "same-origin",
    mode: "same-origin",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

const t = (key, fallback = "") => (typeof state.dict[key] === "string" ? state.dict[key] : fallback);

// Renders translator-supplied strings that may contain only <em> and <br>.
function setRich(element, value) {
  const nodes = [];
  for (const part of value.split(/(<em>.*?<\/em>|<br\s*\/?>)/)) {
    if (!part) continue;
    if (/^<br/.test(part)) nodes.push(document.createElement("br"));
    else if (part.startsWith("<em>")) {
      const em = document.createElement("em");
      em.textContent = part.slice(4, -5);
      nodes.push(em);
    } else nodes.push(document.createTextNode(part));
  }
  element.replaceChildren(...nodes);
}

function applyTranslations() {
  document.documentElement.lang = LOCALE;
  for (const element of document.querySelectorAll("[data-i18n]")) {
    const value = t(element.dataset.i18n);
    if (value) element.textContent = value;
  }
  for (const element of document.querySelectorAll("[data-i18n-rich]")) {
    const value = t(element.dataset.i18nRich);
    if (value) setRich(element, value);
  }
  for (const element of document.querySelectorAll("[data-i18n-attr]")) {
    for (const pair of element.dataset.i18nAttr.split(";")) {
      const [attribute, key] = pair.split(":");
      const value = t(key);
      if (attribute && value) element.setAttribute(attribute, value);
    }
  }
}

async function loadStrings() {
  try {
    state.dict = await getJson(`assets/i18n/${LOCALE}.json`);
  } catch {
    state.dict = {}; // the English text in the HTML stays
  }
  applyTranslations();
  renderStats();
  renderContacts();
  renderPartners();
}

// ---- Statistics ----------------------------------------------------------

const numberFormat = () => new Intl.NumberFormat(LOCALE);

// Counters grow slowly enough to be seen (OWNER 10.12.2026): about three and a half seconds, one after another.
function countUp(element, target, delay = 0) {
  if (reduceMotion || state.counted) {
    element.textContent = numberFormat().format(target);
    return;
  }
  element.textContent = numberFormat().format(0);
  const start = performance.now() + delay;
  const duration = 3600;
  const step = (now) => {
    if (now < start) return requestAnimationFrame(step);
    const progress = Math.min(1, (now - start) / duration);
    const eased = 1 - (1 - progress) ** 4;
    element.textContent = numberFormat().format(Math.round(target * eased));
    if (progress < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function regionName(iso, fallback) {
  try {
    return new Intl.DisplayNames([LOCALE], { type: "region" }).of(iso) || fallback;
  } catch {
    return fallback;
  }
}

function renderStats() {
  const body = document.querySelector("[data-stats]");
  const unavailable = document.querySelector("[data-stats-unavailable]");
  const stats = state.stats;
  renderMap(); // the map also works from the market tiers alone
  if (!stats) {
    body.hidden = true;
    unavailable.hidden = false;
    return;
  }
  unavailable.hidden = true;
  body.hidden = false;

  const format = numberFormat();
  for (const element of body.querySelectorAll("[data-metric]")) {
    const value = stats[element.dataset.metric];
    if (Number.isSafeInteger(value)) element.textContent = format.format(value);
  }
  body.querySelector("[data-opportunities]").hidden = !Number.isSafeInteger(stats.opportunities);

  const markets = body.querySelector('[data-breakdown="countries"]');
  markets.replaceChildren(...stats.breakdowns.countries.map(([label, count]) => {
    const item = document.createElement("li");
    const name = document.createElement("span");
    const value = document.createElement("span");
    const iso = MAP_POINTS[label]?.[2];
    name.textContent = iso ? regionName(iso, label) : label;
    value.textContent = format.format(count);
    item.append(name, value);
    return item;
  }));

  const industries = body.querySelector('[data-breakdown="industries"]');
  industries.replaceChildren(...stats.breakdowns.industries.map(([label]) => {
    const item = document.createElement("li");
    item.textContent = t(`industry.${label}`, label);
    return item;
  }));

  const time = body.querySelector("[data-stats-date]");
  const date = parseDay(stats.asOf);
  time.dateTime = stats.asOf;
  time.textContent = new Intl.DateTimeFormat(LOCALE, { dateStyle: "long", timeZone: "UTC" }).format(date);
}

function observeCounters() {
  const body = document.querySelector("[data-stats]");
  const start = () => {
    let order = 0;
    for (const element of body.querySelectorAll("[data-metric]")) {
      const value = state.stats?.[element.dataset.metric];
      if (Number.isSafeInteger(value)) countUp(element, value, 350 * order++);
    }
    state.counted = true;
  };
  if (!("IntersectionObserver" in window)) return start();
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) {
      observer.disconnect();
      start();
    }
  }, { threshold: 0.25 });
  observer.observe(body);
}

// ---- Map -----------------------------------------------------------------

function svg(name, attributes) {
  const element = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  return element;
}

// Regions of the map markets (ISO 3166-1 alpha-2). Arcs join each market to the strongest market of its
// region, and the regional hubs to each other: a network drawn from the approved aggregates only.
const REGION = {
  US: "na", CA: "na",
  MX: "latam", CO: "latam", PE: "latam", CL: "latam", AR: "latam", BR: "latam", PA: "latam",
  GB: "europe", IE: "europe", FR: "europe", DE: "europe", NL: "europe", BE: "europe", CH: "europe", AT: "europe", IT: "europe",
  ES: "europe", PT: "europe", PL: "europe", NO: "europe", SE: "europe", DK: "europe", FI: "europe", CZ: "europe", RO: "europe", GR: "europe",
  TR: "mideast", IL: "mideast", AE: "mideast", SA: "mideast", QA: "mideast",
  EG: "africa", MA: "africa", NG: "africa", KE: "africa", ZA: "africa",
  IN: "southasia", PK: "southasia",
  SG: "apac", MY: "apac", ID: "apac", TH: "apac", VN: "apac", PH: "apac", CN: "apac", HK: "apac", JP: "apac", KR: "apac", AU: "apac", NZ: "apac",
};
const TRUNKS = [["na", "europe"], ["latam", "europe"], ["na", "latam"], ["latam", "africa"], ["europe", "africa"],
  ["europe", "mideast"], ["europe", "southasia"], ["mideast", "southasia"], ["africa", "mideast"], ["southasia", "apac"], ["mideast", "apac"]];

function mapNodes() {
  const byLabel = new Map();
  for (const [label, tier] of state.markets?.markets || []) {
    if (MAP_POINTS[label]) byLabel.set(MAP_POINTS[label][2], { label, tier, count: null });
  }
  for (const [label, count] of state.stats?.breakdowns.countries || []) {
    if (MAP_POINTS[label]) byLabel.set(MAP_POINTS[label][2], { label, tier: tierOf(count), count });
  }
  return [...byLabel.values()].map((node) => ({ ...node, x: MAP_POINTS[node.label][0], y: MAP_POINTS[node.label][1],
    iso: MAP_POINTS[node.label][2], region: REGION[MAP_POINTS[node.label][2]] })).filter((node) => node.region);
}

function arcPath(from, to, lift) {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const cx = (from.x + to.x) / 2;
  const cy = (from.y + to.y) / 2 - Math.min(150, distance * lift);
  return `M${from.x} ${from.y}Q${cx.toFixed(1)} ${cy.toFixed(1)} ${to.x} ${to.y}`;
}

function renderMap() {
  const overlay = document.querySelector("[data-map]");
  if (!overlay) return;
  overlay.setAttribute("viewBox", `0 0 ${MAP_SIZE[0]} ${MAP_SIZE[1]}`);
  const nodes = mapNodes();
  if (!nodes.length) {
    overlay.replaceChildren();
    return;
  }
  const format = numberFormat();
  const strongest = (a, b) => (b.tier - a.tier) || ((b.count || 0) - (a.count || 0)) || a.label.localeCompare(b.label);
  const hubs = {};
  for (const node of [...nodes].sort(strongest)) hubs[node.region] ??= node;
  const defs = svg("defs", {});
  const gradient = svg("linearGradient", { id: "arc-gold", gradientUnits: "userSpaceOnUse", x1: 0, y1: 0, x2: MAP_SIZE[0], y2: 0 });
  for (const [offset, color] of [[0, "#f6ead0"], [0.5, "#d8b880"], [1, "#f6ead0"]]) gradient.append(svg("stop", { offset, "stop-color": color }));
  defs.append(gradient);
  const arcs = svg("g", { class: "arcs" });
  const links = [];
  for (const [a, b] of TRUNKS) {
    if (!hubs[a] || !hubs[b]) continue;
    arcs.append(svg("path", { d: arcPath(hubs[a], hubs[b], 0.3), pathLength: 100, class: `arc arc-trunk tier-${Math.min(hubs[a].tier, hubs[b].tier)}` }));
    links.push([hubs[a].label, hubs[b].label, true]);
  }
  // Each market joins the nearest stronger market of its region, so every region forms a tree around its hub.
  const ranked = [...nodes].sort(strongest);
  ranked.forEach((node, index) => {
    if (hubs[node.region] === node) return;
    const stronger = ranked.slice(0, index).filter((other) => other.region === node.region);
    const target = stronger.reduce((best, other) =>
      (Math.hypot(other.x - node.x, other.y - node.y) < Math.hypot(best.x - node.x, best.y - node.y) ? other : best));
    arcs.append(svg("path", { d: arcPath(node, target, 0.22), pathLength: 100, class: `arc arc-spoke tier-${node.tier}` }));
    links.push([node.label, target.label, false]);
  });
  const points = svg("g", { class: "nodes" });
  for (const node of [...nodes].sort((a, b) => a.tier - b.tier)) {
    const radius = 1.6 + node.tier * 1.15;
    const group = svg("g", { class: `node tier-${node.tier}${hubs[node.region] === node ? " hub" : ""}`, transform: `translate(${node.x} ${node.y})` });
    const title = svg("title", {});
    title.textContent = regionName(node.iso, node.label) + (node.count ? ` · ${format.format(node.count)}` : "");
    group.append(title, svg("circle", { r: radius * 2.6, class: "halo" }), svg("circle", { r: radius, class: "dot" }));
    points.append(group);
  }
  // Names of the key markets (only those present in the approved aggregates); hidden on narrow screens.
  const labels = svg("g", { class: "map-labels" });
  for (const node of nodes) {
    const place = MAP_LABELS[node.iso];
    if (!place) continue;
    const text = svg("text", { x: node.x + place[0], y: node.y + place[1], "text-anchor": place[2], class: "map-label" });
    text.textContent = regionName(node.iso, node.label);
    labels.append(text);
  }
  // Arcs form one after another, slowly (OWNER 10.12.2026), once the map is in view.
  [...arcs.children].forEach((arc, i) => { arc.style.animationDelay = `${(0.45 * i).toFixed(2)}s`; });
  overlay.replaceChildren(defs, arcs, points, labels);
  observeWorld(overlay.closest(".world"));
  state.globeNetwork = [nodes.map((node) => ({ label: node.label, tier: node.tier })), links];
  state.globe?.setNetwork(...state.globeNetwork);
}

function observeWorld(world) {
  if (!world || world.dataset.observed) return;
  world.dataset.observed = "1";
  if (!("IntersectionObserver" in window)) return world.classList.add("in-view");
  const observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) { world.classList.add("in-view"); observer.disconnect(); }
  }, { threshold: 0.2 });
  observer.observe(world);
}

// Hero globe; the static artwork is loaded only where the globe cannot run.
function initGlobe() {
  const host = document.querySelector("[data-globe]");
  if (!host) return;
  try {
    state.globe = mountGlobe(host, { reduceMotion });
  } catch {
    state.globe = null;
  }
  if (state.globe) {
    host.classList.add("globe-on");
    if (state.globeNetwork) state.globe.setNetwork(...state.globeNetwork);
    return;
  }
  const img = host.querySelector("[data-globe-fallback]");
  if (!img) return;
  img.srcset = img.dataset.srcset;
  img.src = img.dataset.src;
  img.hidden = false;
}

// Key markets named on the map: [dx, dy, anchor] relative to the market point.
const MAP_LABELS = { US: [-10, -8, "end"], MX: [-9, 4, "end"], CO: [-9, 6, "end"], BR: [10, 6, "start"], GB: [-10, -8, "end"],
  ES: [-10, 12, "end"], AE: [-8, -10, "end"], IN: [10, 10, "start"], ZA: [10, 6, "start"], NG: [-9, 10, "end"] };

// ---- Contacts and partners -----------------------------------------------

function renderContacts() {
  const contacts = state.config?.contacts || {};
  for (const link of document.querySelectorAll("[data-contact]")) {
    const channel = link.dataset.contact;
    let href = contactHref(channel, contacts[channel]);
    if (href && (channel === "shadowbridge" || channel === "b2b")) {
      const campaign = channel === "b2b" ? { ...state.config.campaign, utm_campaign: "market-intro" } : state.config.campaign;
      href = withCampaign(href, campaign);
    }
    const detail = link.querySelector("[data-contact-detail]");
    // E-mail is the main contact; another channel (WhatsApp Business, deferred) appears only once it is configured.
    const item = link.closest(".contact-list li");
    if (item && channel !== "email") item.hidden = !href;
    if (href) {
      link.href = href;
      link.removeAttribute("aria-disabled");
      link.classList.remove("is-inactive");
      if (href.startsWith("https:")) {
        link.target = "_blank";
        link.rel = "noopener";
      }
      if (detail) detail.textContent = channel === "email" ? contacts.email.address : new URL(href).hostname;
    } else {
      link.removeAttribute("href");
      link.removeAttribute("target");
      link.setAttribute("aria-disabled", "true");
      link.classList.add("is-inactive");
      if (detail) detail.textContent = t("contact.soon", "Available soon");
    }
  }
}

// One promotion block per partner, in English. Shown only when the OWNER-approved promotion has at least one live
// product link. The private preview build shows drafts with demonstration links (previewLinks) on the partner's own hosts.
const PRODUCT_ID = /^[a-z0-9-]{2,30}$/;

function renderPartners() {
  const section = document.querySelector("[data-partners]");
  const list = section.querySelector("[data-partner-list]");
  const partners = Array.isArray(state.config?.partners) ? state.config.partners : [];
  const blocks = [];
  for (const partner of partners) {
    const copy = partner.copy?.en;
    const products = (Array.isArray(partner.products) ? partner.products : []).filter((id) => PRODUCT_ID.test(id) && copy?.[id]);
    const links = Object.fromEntries(products.map((id) => [id, partnerLink(partner, id, "site")]));
    const live = partnerLive(partner) && Object.values(links).some(Boolean);
    const demo = !live && partnerDemo(partner);
    if (!copy || !products.length || (!live && !demo && !state.preview)) continue;
    if (!live) {
      // Public demonstration or private preview: the partner's public pages, accepted only on its declared hosts.
      for (const id of products) {
        links[id] = demo ? partnerDemoLink(partner, id) : httpsUrl(partner.previewLinks?.[id], partner.allowedHosts)?.href ?? null;
      }
    }
    blocks.push(promotionBlock(partner, copy, products, links, blocks.length === 0, live ? "live" : demo ? "demo" : "preview"));
  }
  list.replaceChildren(...blocks);
  const visible = blocks.length > 0;
  // A partner headline carries its own eyebrow; the generic section eyebrow would repeat it.
  section.querySelector("[data-partners-eyebrow]").hidden = blocks.some((block) => block.querySelector(".promo-eyebrow"));
  section.hidden = !visible;
  section.querySelector("[data-preview-banner]").hidden = !(visible && state.preview);
  document.querySelector("[data-partners-link]").hidden = !visible;
  observeImpressions(list);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// A product icon (the partner's own mark), only a file under assets/partners/ with its declared size; otherwise the plain gold ring.
function productIcon(partner, id) {
  const icon = partner.brandAssets?.products?.[id];
  if (!icon || !/^assets\/partners\/[a-z0-9-]+\.(svg|png|webp)$/.test(icon.src || "") ||
    !Number.isInteger(icon.width) || !Number.isInteger(icon.height) || typeof icon.alt !== "string") return null;
  const img = document.createElement("img");
  Object.assign(img, { src: icon.src, width: icon.width, height: icon.height, alt: icon.alt, className: "product-icon", decoding: "async" });
  return img;
}

// The partner's official logo, only as supplied (a file under assets/partners/), never redrawn or recoloured.
function partnerLogo(partner) {
  const logo = partner.brandAssets?.logo;
  if (!logo || !/^assets\/partners\/[a-z0-9-]+\.(svg|png|webp)$/.test(logo.src || "") ||
    !Number.isInteger(logo.width) || !Number.isInteger(logo.height) || typeof logo.alt !== "string") return null;
  const img = document.createElement("img");
  Object.assign(img, { src: logo.src, width: logo.width, height: logo.height, alt: logo.alt, className: "partner-logo", decoding: "async" });
  return img;
}

// Minimal module: an advertisement label and one black-and-gold card per product (name and one button).
// The button carries the individual link exactly as configured; on a computer it opens the QR panel instead.
// mode: "live" (approved individual links, advertisement), "demo" (public pages, the buttons only: no advertisement
// label, descriptions or declarations) or "preview" (private negotiation build).
function promotionBlock(partner, copy, products, links, first, mode) {
  const block = el("article", "promo");
  block.dataset.partner = partner.id;
  block.lang = "en";
  const frame = el("div", "promo-frame");
  const head = el("header", "promo-head");
  if (mode !== "demo") head.append(el("p", "ad-label", copy.label));
  const logo = partnerLogo(partner);
  if (logo) head.append(logo);
  if (copy.eyebrow) {
    head.classList.add("promo-head-centered");
    head.append(el("p", "promo-eyebrow", copy.eyebrow));
  }
  const title = el("h2", copy.title ? "promo-title" : "visually-hidden");
  if (first) title.id = "partners-title";
  if (copy.title) setRich(title, copy.title);
  else title.textContent = mode === "demo" ? partner.brand : `${copy.label}: ${partner.brand}`;
  head.append(title);
  if (copy.lead) head.append(el("p", "promo-lead", copy.lead));
  if (copy.closing) head.append(el("p", "promo-closing", copy.closing));
  frame.append(head);
  const cards = el("div", "promo-products");
  products.forEach((id) => {
    const product = copy[id];
    const href = links[id];
    const card = el("section", "product-card");
    card.dataset.product = id;
    card.setAttribute("aria-label", product.title);
    const ring = el("span", "product-ring");
    const icon = productIcon(partner, id);
    if (icon) { ring.classList.add("has-icon"); ring.append(icon); }
    card.append(ring);
    if (product.tag) card.append(el("p", "card-tag", product.tag));
    card.append(el("h3", "product-name", product.title));
    if (product.text) card.append(el("p", "product-text", product.text));
    const button = el("a", "button button-gold-pill");
    button.append(el("span", "", product.cta));
    if (href) {
      button.setAttribute("href", href); // exactly as configured: the QR code encodes this same string
      button.target = "_blank";
      button.rel = mode === "live" ? "noopener noreferrer sponsored" : "noopener noreferrer nofollow";
      button.dataset.track = "partner-click";
      if (mode === "preview") button.dataset.demo = "true";
      button.setAttribute("aria-label", `${product.cta} (${t("partners.newtab", "opens in a new tab")})`);
    } else {
      button.setAttribute("aria-disabled", "true");
      button.classList.add("is-inactive");
      button.addEventListener("click", (event) => event.preventDefault());
    }
    card.append(button);
    if (!href) card.append(el("p", "pending-note", t("partners.pending", "Link pending approval")));
    cards.append(card);
  });
  frame.append(cards);
  if (mode !== "demo" && copy.note) frame.append(el("p", "promo-note", copy.note));
  block.append(frame);
  return block;
}

// ---- Partner buttons: phone opens the link, computer shows the QR panel ----

// Phones and tablets (touch, no hover) open the link directly; a computer shows the QR code first.
const opensDirectly = () => window.matchMedia("(hover: none) and (pointer: coarse)").matches;

function qrSvg(text) {
  const qr = encodeQr(text, { ecc: "M", border: 4 });
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${qr.size} ${qr.size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  const label = document.createElementNS(SVG_NS, "title");
  label.textContent = "QR code";
  const back = document.createElementNS(SVG_NS, "rect");
  back.setAttribute("width", String(qr.size));
  back.setAttribute("height", String(qr.size));
  back.setAttribute("class", "qr-back");
  let d = "";
  qr.data.forEach((row, y) => row.forEach((dark, x) => { if (dark) d += `M${x} ${y}h1v1h-1z`; }));
  const modules = document.createElementNS(SVG_NS, "path");
  modules.setAttribute("d", d);
  modules.setAttribute("class", "qr-modules");
  svg.append(label, back, modules);
  return svg;
}

function openQrPanel(button) {
  const dialog = document.querySelector("[data-qr-dialog]");
  if (!dialog || typeof dialog.showModal !== "function") return false;
  const href = button.getAttribute("href");
  const card = button.closest("[data-product]");
  const block = button.closest("[data-partner]");
  const label = dialog.querySelector("[data-qr-label]");
  label.textContent = block.querySelector(".ad-label")?.textContent || "";
  label.hidden = !label.textContent;
  dialog.querySelector("[data-qr-name]").textContent = card.querySelector(".product-name")?.textContent || "";
  const code = dialog.querySelector("[data-qr-code]");
  code.dataset.qrText = href;
  code.replaceChildren(qrSvg(href));
  const open = dialog.querySelector("[data-qr-open]");
  open.setAttribute("href", href);
  open.dataset.partner = block.dataset.partner;
  open.dataset.product = card.dataset.product;
  dialog.querySelector("[data-qr-cta]").textContent = button.textContent.trim();
  dialog.querySelector("[data-qr-demo]").hidden = button.dataset.demo !== "true";
  dialog.showModal();
  return true;
}

function initQrPanel() {
  const dialog = document.querySelector("[data-qr-dialog]");
  if (!dialog) return;
  // A click on the dimmed backdrop (outside the panel) closes it.
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener("close", () => {
    dialog.querySelector("[data-qr-code]").replaceChildren();
    document.querySelector(`[data-partner="${dialog.querySelector("[data-qr-open]").dataset.partner}"] ` +
      `[data-product="${dialog.querySelector("[data-qr-open]").dataset.product}"] .button`)?.focus();
  });
}

// ---- Statistics (existing self-hosted Umami, only after the visitor allows it) ----
// This site sends its own events to the official Umami interface POST /api/send on the statistics host. The tracker
// script served there (sb-stats.js) is limited to the B2B Market and records nothing on other sites.
// Sent only after consent and only on the configured domains: the path with campaign tags (utm_*) and nothing else from
// the address, the referring site without its path, language and screen size. No cookie and no identifier; Umami applies
// its own bot check, and the statistics host drops requests with Do Not Track or Global Privacy Control.

const STATS_KEY = "em-stats";
const CAMPAIGN_TAGS = /^utm_(?:source|medium|campaign|content|term)$/;
const analytics = { config: null, on: false, seen: new Set(), observer: null };

function statsEvent(name, data) {
  const tags = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(location.search)) {
    if (CAMPAIGN_TAGS.test(key) && value.length <= 100) tags.append(key, value);
  }
  let referrer = "";
  try {
    const from = new URL(document.referrer);
    if (/^https?:$/.test(from.protocol) && from.hostname !== location.hostname && !from.username && !from.password) referrer = `${from.protocol}//${from.hostname}/`;
  } catch {
    // No referring site.
  }
  const query = tags.toString();
  const payload = {
    website: analytics.config.websiteId,
    hostname: location.hostname,
    url: location.pathname + (query ? `?${query}` : ""),
    referrer,
    language: /^[a-z]{2,3}(?:-[A-Za-z]{2,8})?$/.test(navigator.language || "") ? navigator.language : "",
    screen: window.screen?.width ? `${Math.round(window.screen.width)}x${Math.round(window.screen.height)}` : "",
    title: "",
  };
  if (name) {
    payload.name = name;
    if (data) payload.data = data;
  }
  return { type: "event", payload };
}

// A page view without a name, an event with one.
function track(name, data) {
  if (!analytics.on) return;
  if (analytics.config.domains.length && !analytics.config.domains.includes(location.hostname)) return;
  fetch(`${analytics.config.origin}/api/send`, {
    method: "POST", keepalive: true, credentials: "omit", mode: "cors", cache: "no-store", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(statsEvent(name, data)),
  }).catch(() => {});
}

// Separate counters per product: partner-<product>-click (the link was opened) and partner-<product>-qr
// (the QR panel was shown on a computer). Conversions are reported by the partner for each individual link.
function trackPartner(partner, product, action, mode) {
  track(`partner-${product}-${action}`, { partner, product, placement: "entremundos", ...(mode ? { mode } : {}) });
}

function startStats() {
  if (analytics.on || !analytics.config) return;
  analytics.on = true;
  track();
  observeImpressions(document.querySelector("[data-partner-list]"));
}

function storedChoice() {
  try {
    return localStorage.getItem(STATS_KEY);
  } catch {
    return null;
  }
}

function setChoice(choice) {
  try {
    localStorage.setItem(STATS_KEY, choice);
  } catch {
    // Without storage the choice applies to this page view only.
  }
  document.querySelector("[data-consent]").hidden = true;
  if (choice === "yes") startStats();
  else if (analytics.on) {
    analytics.on = false;
    analytics.observer?.disconnect();
    window.location.reload();
  }
}

function initStats() {
  analytics.config = statsConfig(state.config);
  const footer = document.querySelector("[data-footer-privacy]");
  const settings = document.querySelector("[data-consent-open]");
  if (!analytics.config || navigator.globalPrivacyControl === true || navigator.doNotTrack === "1" || window.doNotTrack === "1") return;
  footer.dataset.i18n = "footer.privacy_stats";
  footer.textContent = t("footer.privacy_stats", footer.textContent);
  settings.hidden = false;
  const bar = document.querySelector("[data-consent]");
  for (const button of bar.querySelectorAll("[data-consent-choice]")) {
    button.addEventListener("click", () => setChoice(button.dataset.consentChoice));
  }
  settings.addEventListener("click", () => {
    bar.hidden = false;
    bar.querySelector("[data-consent-choice]").focus();
  });
  const choice = storedChoice();
  if (choice === "yes") startStats();
  else if (choice !== "no") bar.hidden = false;
}

// Counts each live product card once per page view when half of it is on screen.
function observeImpressions(list) {
  if (!analytics.on || !list || !("IntersectionObserver" in window)) return;
  analytics.observer?.disconnect();
  analytics.observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const card = entry.target;
      const key = `${card.closest("[data-partner]").dataset.partner}:${card.dataset.product}`;
      if (analytics.seen.has(key)) continue;
      analytics.seen.add(key);
      trackPartner(key.split(":")[0], card.dataset.product, "impression");
    }
  }, { threshold: 0.5 });
  for (const card of list.querySelectorAll(".product-card")) {
    if (card.querySelector("a[href]")) analytics.observer.observe(card);
  }
}

// One event per destination, so each is counted separately: the B2B Market, ShadowBridge and the business e-mail.
const CONTACT_EVENTS = { b2b: "b2b-visit", shadowbridge: "sb-visit", email: "email-contact", whatsapp: "whatsapp-contact" };

function initClickTracking() {
  document.addEventListener("click", (event) => {
    const link = event.target.closest("a[href]");
    if (!link) return;
    if (link.dataset.track === "partner-click") {
      const partner = link.closest("[data-partner]").dataset.partner;
      const product = link.closest("[data-product]").dataset.product;
      const ownTab = event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
      if (!ownTab && !opensDirectly() && openQrPanel(link)) {
        event.preventDefault();
        trackPartner(partner, product, "qr");
      } else {
        trackPartner(partner, product, "click", "direct");
      }
    } else if (link.matches("[data-qr-open]")) {
      trackPartner(link.dataset.partner, link.dataset.product, "click", "qr-panel");
      link.closest("dialog")?.close(); // the link opens in a new tab; the panel has done its job
    } else if (CONTACT_EVENTS[link.dataset.contact]) {
      track(CONTACT_EVENTS[link.dataset.contact], { placement: link.closest("section[id], dialog[id]")?.id || "page" });
    }
  });
}

// ---- Navigation ----------------------------------------------------------

function initNavigation() {
  const header = document.querySelector("[data-header]");
  const toggle = document.querySelector("[data-menu-toggle]");
  const close = () => {
    header.dataset.open = "false";
    toggle.setAttribute("aria-expanded", "false");
  };
  toggle.addEventListener("click", () => {
    const open = header.dataset.open !== "true";
    header.dataset.open = String(open);
    toggle.setAttribute("aria-expanded", String(open));
  });
  for (const link of document.querySelectorAll(".site-nav a")) link.addEventListener("click", close);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
  });
  for (const link of document.querySelectorAll('a[aria-disabled="true"]')) {
    link.addEventListener("click", (event) => {
      if (link.getAttribute("aria-disabled") === "true") event.preventDefault();
    });
  }
  const onScroll = () => header.classList.toggle("is-scrolled", window.scrollY > 24);
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
  document.querySelector("[data-year]").textContent = String(new Date().getFullYear());
}

async function init() {
  initNavigation();
  const loading = Promise.allSettled([getJson("config/site.json"), getJson("data/stats.json"), getJson("data/markets.json")]);
  // The globe starts after the first paint (the text stays the largest paint); connections join when the aggregates arrive.
  requestAnimationFrame(() => setTimeout(initGlobe, 0));
  const [config, stats, markets] = await loading;
  state.config = config.status === "fulfilled" && config.value?.schemaVersion === 1 ? config.value : null;
  state.preview = state.config?.preview === true;
  state.stats = stats.status === "fulfilled" && !checkSiteStats(stats.value) ? stats.value : null;
  state.markets = markets.status === "fulfilled" && !checkMarkets(markets.value) ? markets.value : null;
  await loadStrings();
  initStats();
  initClickTracking();
  initQrPanel();
  initReview({ config: state.config, track });
  if (state.stats) observeCounters();
  document.documentElement.classList.add("is-ready");
}

init();
