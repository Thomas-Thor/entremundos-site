#!/usr/bin/env node
// Pre-publication check for the static site. It does not depend on the mail provider:
// the e-mail button stays on only when the configured domain actually receives mail.
//
//   node tools/publish-check.mjs                 confidentiality, config, stats, MX check
//   node tools/publish-check.mjs --offline       the same without DNS lookups
//   node tools/publish-check.mjs --dns-report    also report the web DNS records (A, AAAA, www)
//   node tools/publish-check.mjs --export DIR    write a clean public copy (no internal pointer
//                                                files) to an empty DIR, scan it, add MANIFEST.sha256
//
// Exit code 0 only when every check passes. Prints one JSON report.
import { createHash } from "node:crypto";
import { promises as dns } from "node:dns";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile, copyFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkMarkets, checkSiteStats, contactHref, partnerDemo, partnerDemoLink, partnerLink, partnerLive, promoCopyProblem, reviewConfig, reviewHandoff, statsConfig } from "../site/assets/js/rules.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Hosts that may appear anywhere in published files.
export const ALLOWED_HOSTS = new Set([
  "entremundos.my", "www.entremundos.my", "shadow-bridge.eu", "b2b.shadow-bridge.eu",
  "www.w3.org", "www.sitemaps.org", "github.com", "scripts.sil.org",
  "stats.shadow-bridge.eu",
]);

// Secrets that must never reach a public file. Internal names (servers, repositories, catalogue
// and vendor names) are listed in private/publish-patterns.json, which is not part of the public copy.
export const SECRET_PATTERNS = [
  /BEGIN [A-Z ]*PRIVATE KEY/, /\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{10,}/,
  /\bsk-[A-Za-z0-9]{16,}/, /\bAKIA[0-9A-Z]{16}\b/, /\bxox[abp]-[A-Za-z0-9-]{10,}/,
];
export const PRIVATE_PATTERNS = await readFile(join(ROOT, "private/publish-patterns.json"), "utf8")
  .then((text) => JSON.parse(text).patterns.map((p) => new RegExp(p.pattern, p.flags || "")), () => []);
export const FORBIDDEN = [...SECRET_PATTERNS, ...PRIVATE_PATTERNS];

const TEXT = /\.(html|css|js|mjs|cjs|json|txt|xml|svg|md|yml|yaml)$/i;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g;
const URL_HOST = /https?:\/\/([A-Za-z0-9.-]+)/g;

/** Findings for one published text file. `allowedEmails` holds the configured contact. */
export function scanText(path, text, allowedEmails, partnerHosts = new Set()) {
  const findings = [];
  for (const pattern of FORBIDDEN) {
    if (pattern.test(text)) findings.push({ path, rule: "forbidden", match: String(pattern) });
  }
  // SVG path data and font licences carry version-like numbers, not addresses.
  const plain = path.endsWith(".svg") ? "" : text.replace(/\sd="[^"]*"/g, "");
  for (const ip of plain.match(IPV4) ?? []) {
    if (ip === "127.0.0.1") continue;
    findings.push({ path, rule: "ip_address", match: ip });
  }
  for (const email of text.match(EMAIL) ?? []) {
    if (!allowedEmails.has(email.toLowerCase())) findings.push({ path, rule: "email", match: email });
  }
  for (const [, host] of text.matchAll(URL_HOST)) {
    if (!ALLOWED_HOSTS.has(host.toLowerCase()) && !partnerHosts.has(host.toLowerCase())) findings.push({ path, rule: "host", match: host });
  }
  return findings;
}

async function listFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

/** Declared hosts of the partners the OWNER approved for the public site (live advertisement or demonstration). */
export function approvedPartnerHosts(config) {
  return new Set((config.partners ?? []).filter((p) => partnerLive(p) || partnerDemo(p))
    .flatMap((p) => p.allowedHosts ?? []).map((h) => String(h).toLowerCase()));
}

/** Scans every text file under `dir`; returns findings and a sha256 manifest. */
export async function scanTree(dir, allowedEmails, partnerHosts = new Set()) {
  const findings = [];
  const manifest = [];
  for (const file of await listFiles(dir)) {
    const bytes = await readFile(file);
    const rel = relative(dir, file).split("\\").join("/");
    manifest.push([createHash("sha256").update(bytes).digest("hex"), rel]);
    if (TEXT.test(file)) findings.push(...scanText(rel, bytes.toString("utf8"), allowedEmails, partnerHosts));
  }
  return { findings, manifest };
}

/** Configuration rules that do not need the network. */
export function checkConfig(config) {
  const problems = [];
  if (config.schemaVersion !== 1) problems.push("config schemaVersion must be 1");
  // The public config holds only OWNER-approved promotions with at least one valid site link;
  // drafts live in partners/ and reach a partner's team only through the private preview.
  for (const partner of config.partners ?? []) {
    const products = Array.isArray(partner.products) ? partner.products : [];
    const live = partnerLive(partner) && products.some((id) => partnerLink(partner, id, "site"));
    const shownAsDemo = partnerDemo(partner) && products.every((id) => partnerDemoLink(partner, id));
    if (!live && !shownAsDemo) {
      problems.push(`partner ${partner.id} is in the public config without OWNER approval and an approved link (or an approved demonstration)`);
    }
    for (const [lang, copy] of Object.entries(partner.copy || {})) {
      const fee = promoCopyProblem(copy, products);
      if (fee) problems.push(`partner ${partner.id} ${lang} copy mentions fees or terms: "${fee}"`);
    }
  }
  if (config.preview === true) problems.push("config.preview must never be published");
  const handoff = config.privateReview?.handoff;
  if (handoff !== undefined && handoff !== "" && !reviewHandoff(config)) {
    problems.push("privateReview.handoff must be exactly https://shadow-bridge.eu/review/?source=entremundos (or empty)");
  }
  const email = config.contacts?.email;
  if (email?.enabled && !contactHref("email", email)) problems.push("e-mail contact is enabled with an invalid address");
  return problems;
}

/** The domain that must receive mail, or null when the e-mail button is off. */
export function mailDomain(config) {
  const email = config.contacts?.email;
  if (!email?.enabled || !contactHref("email", email)) return null;
  return email.address.split("@")[1].toLowerCase();
}

/** A partner whose promotion is not approved in the public config must not be named in site/. */
export async function draftBrandFindings(config, siteDir) {
  let files = [];
  try { files = (await readdir(join(ROOT, "partners"))).filter((f) => f.endsWith(".json")); } catch { return []; }
  const live = new Set((config.partners ?? []).filter((p) => partnerLive(p) || partnerDemo(p)).map((p) => p.id));
  const findings = [];
  for (const file of files) {
    const draft = JSON.parse(await readFile(join(ROOT, "partners", file), "utf8"));
    if (live.has(draft.id) || typeof draft.brand !== "string" || !draft.brand.trim()) continue;
    const pattern = new RegExp(`\\b${draft.brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    for (const path of await listFiles(siteDir)) {
      if (!TEXT.test(path)) continue;
      if (pattern.test(await readFile(path, "utf8"))) {
        findings.push({ path: relative(siteDir, path), rule: "unapproved_partner", match: draft.brand });
      }
    }
  }
  return findings;
}

/** With statistics enabled, the page CSP must allow the statistics origin for scripts and data. */
export async function cspFindings(config) {
  const stats = statsConfig(config);
  const review = reviewConfig(config);
  if (!stats && !review) return [];
  const html = await readFile(join(ROOT, "site/index.html"), "utf8");
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] ?? "";
  const directive = (name) => csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";
  const missing = (name, origin) => !directive(name).split(/\s+/).includes(origin);
  return [
    ...(stats ? ["script-src", "connect-src"].filter((name) => missing(name, stats.origin)).map((name) => `CSP ${name} does not allow ${stats.origin}`) : []),
    // An open private review intake posts to the shared OWNER queue on the B2B Market: only that origin may be added.
    ...(review && missing("connect-src", review.origin) ? [`CSP connect-src does not allow ${review.origin} (private review intake)`] : []),
  ];
}

const PAGES_A = ["185.199.108.153", "185.199.109.153", "185.199.110.153", "185.199.111.153"];

async function lookup(fn, name) {
  try { return await fn(name); } catch (error) { return { error: error.code ?? String(error) }; }
}

// The public copy is an allowlist: the published site/ folder, the Pages workflow and the two tools that workflow runs.
// Everything else (tests, drafts, preview and review templates, private patterns, internal pointer files, this
// repository's history) stays in the private source repository.
export const PUBLIC_FILES = [/^site\//, /^\.github\/workflows\/pages\.yml$/, /^tools\/publish-check\.mjs$/, /^\.gitignore$/];
const PUBLIC_README = `# Entre Mundos | entremundos.my

Published copy of the Entre Mundos website: a static site in English, with no
database, no cookies and no third-party requests.

This repository is written by an automated, approved publication step from a
private source repository. Changes made here are overwritten; please do not open
pull requests. Contact: see the website.
`;
const PUBLIC_PACKAGE = { name: "entremundos-site", private: true, type: "module", license: "UNLICENSED",
  engines: { node: ">=20" }, scripts: { check: "node tools/publish-check.mjs" } };

export function publicFiles(tracked) {
  return tracked.filter((file) => PUBLIC_FILES.some((rule) => rule.test(file)));
}

async function exportClean(target) {
  await mkdir(target, { recursive: true });
  if ((await readdir(target)).length) throw new Error(`export directory is not empty: ${target}`);
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT }).toString("utf8").split("\0").filter(Boolean);
  const files = publicFiles(tracked);
  for (const file of files) {
    const to = join(target, file);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(join(ROOT, file), to);
  }
  await writeFile(join(target, "README.md"), PUBLIC_README);
  await writeFile(join(target, "package.json"), JSON.stringify(PUBLIC_PACKAGE, null, 2) + "\n");
  return { files: files.length + 2, kept: tracked.length - files.length };
}

async function main(argv) {
  const offline = argv.includes("--offline");
  const exportAt = argv.includes("--export") ? argv[argv.indexOf("--export") + 1] : null;
  const report = { ok: true, checks: {} };
  const fail = (key, detail) => { report.ok = false; report.checks[key] = { ok: false, ...detail }; };

  const config = JSON.parse(await readFile(join(ROOT, "site/config/site.json"), "utf8"));
  const domain = mailDomain(config);
  // The site's own address may appear even while its button is off (no-JS fallback text).
  const own = config.contacts?.email?.address;
  const allowedEmails = new Set(typeof own === "string" ? [own.toLowerCase()] : []);

  const configProblems = checkConfig(config);
  if (configProblems.length) fail("config", { problems: configProblems });
  else report.checks.config = { ok: true, emailButton: domain ? "on" : "off" };

  const stats = JSON.parse(await readFile(join(ROOT, "site/data/stats.json"), "utf8"));
  const statsProblem = checkSiteStats(stats, Date.now());
  if (statsProblem) fail("stats", { problem: statsProblem });
  else report.checks.stats = { ok: true, asOf: stats.asOf };

  const markets = JSON.parse(await readFile(join(ROOT, "site/data/markets.json"), "utf8"));
  const marketsProblem = checkMarkets(markets, Date.now());
  if (marketsProblem) fail("markets", { problem: marketsProblem });
  else report.checks.markets = { ok: true, asOf: markets.asOf, markets: markets.markets.length };

  const site = await scanTree(join(ROOT, "site"), allowedEmails, approvedPartnerHosts(config));
  site.findings.push(...await draftBrandFindings(config, join(ROOT, "site")));
  const csp = await cspFindings(config);
  if (csp.length) fail("analytics", { problems: csp });
  const digest = createHash("sha256").update(site.manifest.map(([h, p]) => `${h}  ${p}\n`).join("")).digest("hex");
  if (site.findings.length) fail("confidentiality", { findings: site.findings });
  else report.checks.confidentiality = { ok: true, files: site.manifest.length, siteManifestSha256: digest };

  if (!offline && domain) {
    const mx = await lookup(dns.resolveMx, domain);
    if (Array.isArray(mx) && mx.length) report.checks.mail = { ok: true, domain, mx: mx.map((r) => r.exchange).sort() };
    else fail("mail", { domain, result: mx, action: "Configure MX for this domain with the chosen provider, or set contacts.email.enabled to false (and update the repository config test) before publishing." });
  } else {
    report.checks.mail = { ok: true, skipped: offline ? "offline" : "e-mail button off" };
  }

  if (!offline && argv.includes("--dns-report")) {
    const a = await lookup(dns.resolve4, "entremundos.my");
    const www = await lookup(dns.resolveCname, "www.entremundos.my");
    report.checks.webDns = {
      ok: true, informational: true, apexA: a, wwwCname: www,
      apexMatchesGitHubPages: Array.isArray(a) && a.length > 0 && a.every((ip) => PAGES_A.includes(ip)),
    };
  }

  if (exportAt) {
    const target = resolve(exportAt);
    const exported = await exportClean(target);
    const scan = await scanTree(target, allowedEmails, approvedPartnerHosts(config));
    // The public copy holds only publishing files: internal names, secrets and draft partner names block it,
    // and so does any unexpected file type.
    const blocking = [...scan.findings.filter((f) => f.rule === "forbidden"), ...await draftBrandFindings(config, target),
      ...scan.manifest.filter(([, p]) => !(p.startsWith("site/") || [".github/workflows/pages.yml", "tools/publish-check.mjs", ".gitignore", "README.md", "package.json"].includes(p)))
        .map(([, p]) => ({ path: p, rule: "not_public" }))];
    const lines = scan.manifest.map(([h, p]) => `${h}  ${p}\n`).join("");
    await writeFile(join(target, "MANIFEST.sha256"), lines);
    const exportDigest = createHash("sha256").update(lines).digest("hex");
    if (blocking.length) fail("export", { dir: target, findings: blocking });
    else report.checks.export = { ok: true, dir: target, ...exported, manifestSha256: exportDigest };
  }

  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.log(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
    process.exitCode = 1;
  });
}

