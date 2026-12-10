import fs from "fs";
import path from "path";

const baseDir = path.resolve("discord-scraper");
const configPath = path.join(baseDir, "search-config.json");
const outDir = path.join(baseDir, "output");
const stateDir = path.join(baseDir, "state");

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const resultsPerQuery = Number(process.env.RESULTS_PER_QUERY || config.resultsPerQuery || 10);
const delayMs = Number(process.env.DELAY_MS || config.delayBetweenRequestsMs || 2500);
const backoffDelayMs = Number(config.backoffDelayMs || 6000);
const maxVerificationFails = Number(config.maxVerificationFails || 1);
const maxZeroExtractRuns = Number(config.maxZeroExtractRuns || 2);

const allowedDomains = (config.allowedDomains || []).map((d) =>
  d.toLowerCase().replace(/^www\./, "")
);
const blockedPathSegments = (config.blockedPathSegments || []).map((p) => p.toLowerCase());
const blockedKeywords = (config.blockedKeywords || []).map((k) => k.toLowerCase());
const categoryMap = config.categoryMap || {};

const seenFile = path.join(stateDir, "seen_links.json");
const healthFile = path.join(stateDir, "source_health.json");
const masterFile = path.join(outDir, "all_servers.json");
const fallbackRawFile = path.join(stateDir, "raw_search_results.json");

const provider = (process.env.SEARCH_PROVIDER || "auto").toLowerCase();
const apiKey = (process.env.SEARCH_API_KEY || "").trim();
const googleCx = (process.env.GOOGLE_CSE_CX || "").trim();

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function cleanText(str) {
  return String(str || "").replace(/\s+/g, " ").trim();
}

function makeSlug(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function parseMemberCount(rawStr) {
  if (!rawStr) return null;
  const cleaned = String(rawStr).trim().toUpperCase().replace(/,/g, "");
  const match = cleaned.match(/^([\d.]+)([KMB])?$/);
  if (!match) return null;
  const num = parseFloat(match[1]);
  if (Number.isNaN(num)) return null;
  const mult =
    match[2] === "K" ? 1000 : match[2] === "M" ? 1000000 : match[2] === "B" ? 1e9 : 1;
  return Math.round(num * mult);
}

function extractMembersFromText(text) {
  const m = String(text || "").match(/\b(\d[\d,.]*[KMB]?)\s+members?\b/i);
  if (!m) return { members: null, membersCount: null };
  const members = m[1];
  return { members, membersCount: parseMemberCount(members) };
}

function cleanServerTitle(rawTitle) {
  let t = cleanText(rawTitle);
  t = t
    .replace(
      /\s*[\|\-–—•·]+\s*(discord\s*servers?|top\.gg|discord\.me|join\s+discord.*|discord\s+server\s+list.*)$/i,
      ""
    )
    .trim();
  return t;
}

function isJunkName(name) {
  const s = cleanText(name);
  if (!s || s.length < 2) return true;
  if (/^[\d,\s.]+[KMB]?$/i.test(s)) return true;
  if (
    /^(home|search|login|register|about|privacy|terms|discord servers|top\.gg|discord\.me)$/i.test(
      s
    )
  ) {
    return true;
  }
  return false;
}

function isVerificationOrChallenge(textOrHtml) {
  const s = String(textOrHtml || "").toLowerCase();
  return (
    s.includes("just a moment") ||
    s.includes("i'm not a robot") ||
    s.includes("im not a robot") ||
    s.includes("verify you are human") ||
    s.includes("complete the verification") ||
    s.includes("cf-browser-verification") ||
    s.includes("turnstile") ||
    s.includes("attention required! | cloudflare")
  );
}

function canonicalLinkKey(rawUrl) {
  if (!rawUrl) return null;
  try {
    const u = new URL(String(rawUrl).trim());
    if (!["http:", "https:"].includes(u.protocol)) return null;
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    u.hash = "";
    for (const key of Array.from(u.searchParams.keys())) {
      const k = key.toLowerCase();
      if (k.startsWith("utm_") || k === "ref" || k === "fbclid" || k === "gclid") {
        u.searchParams.delete(key);
      }
    }
    u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    return u.toString().toLowerCase();
  } catch {
    return null;
  }
}

function normalizeServerUrl(rawUrl, activeAllowedDomains) {
  if (!rawUrl) return null;
  try {
    const u = new URL(String(rawUrl).trim());
    if (!["http:", "https:"].includes(u.protocol)) return null;

    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const domainAllowed = activeAllowedDomains.some(
      (allowed) => host === allowed || host.endsWith(`.${allowed}`)
    );
    if (!domainAllowed) return null;

    const pathnameLower = u.pathname.toLowerCase();
    if (!pathnameLower || pathnameLower === "/") return null;

    const hasBlockedSegment = blockedPathSegments.some(
      (seg) => pathnameLower.startsWith(seg) || pathnameLower.includes(`${seg}/`)
    );
    if (hasBlockedSegment) return null;

    u.hostname = host;
    u.hash = "";
    for (const key of Array.from(u.searchParams.keys())) {
      const k = key.toLowerCase();
      if (k.startsWith("utm_") || k === "ref" || k === "fbclid" || k === "gclid") {
        u.searchParams.delete(key);
      }
    }
    u.pathname = u.pathname.replace(/\/+$/, "");
    return u.toString();
  } catch {
    return null;
  }
}

function isBlockedContent(blob) {
  const lower = String(blob || "").toLowerCase();
  return blockedKeywords.some((kw) => kw && lower.includes(kw));
}

function getCategoryFileName(category) {
  const normalized = cleanText(category).toLowerCase();
  return categoryMap[normalized] || "other.json";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const healthState = readJson(healthFile, {
  disabledDomains: [],
  quarantinedLinks: [],
  linkStats: {}
});
healthState.disabledDomains = Array.from(
  new Set((healthState.disabledDomains || []).map((d) => String(d).toLowerCase()))
);
healthState.quarantinedLinks = Array.from(
  new Set((healthState.quarantinedLinks || []).map((l) => String(l).toLowerCase()))
);
healthState.linkStats = healthState.linkStats || {};

let healthDirty = false;

const disabledDomainSet = new Set(healthState.disabledDomains);
const quarantinedLinkSet = new Set(healthState.quarantinedLinks);

function getActiveAllowedDomains() {
  return allowedDomains.filter((d) => !disabledDomainSet.has(d));
}

function getDomainFromUrl(rawUrl) {
  try {
    return new URL(String(rawUrl).trim()).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function recordLinkOutcome(rawUrl, { verification = false, extractedCount = 0, reason = "" }) {
  const key = canonicalLinkKey(rawUrl);
  if (!key) return;
  const stats = healthState.linkStats[key] || {
    url: cleanText(rawUrl),
    verificationFails: 0,
    zeroExtractRuns: 0,
    successRuns: 0,
    lastReason: "",
    updatedAt: null
  };

  if (verification) {
    stats.verificationFails += 1;
    stats.lastReason = reason || "verification/challenge";
  } else if (extractedCount === 0) {
    stats.zeroExtractRuns += 1;
    stats.lastReason = reason || "0 servers extracted";
  } else {
    stats.zeroExtractRuns = 0;
    stats.successRuns += 1;
    stats.lastReason = "ok";
  }
  stats.updatedAt = new Date().toISOString();
  healthState.linkStats[key] = stats;
  healthDirty = true;

  if (
    stats.verificationFails >= maxVerificationFails ||
    stats.zeroExtractRuns >= maxZeroExtractRuns
  ) {
    if (!quarantinedLinkSet.has(key)) {
      quarantinedLinkSet.add(key);
      healthState.quarantinedLinks.push(key);
      console.warn(
        `[Auto-Removed Link] ${stats.url} -> reason: ${stats.lastReason} (verifFails=${stats.verificationFails}, zeroRuns=${stats.zeroExtractRuns})`
      );
    }

    const domain = getDomainFromUrl(rawUrl);
    if (domain && stats.verificationFails >= maxVerificationFails) {
      if (!disabledDomainSet.has(domain)) {
        disabledDomainSet.add(domain);
        healthState.disabledDomains.push(domain);
        console.warn(`[Auto-Disabled Domain] ${domain} due to verification/challenge.`);
      }
    }
  }
}

async function queryGoogleCustomSearch(query, num) {
  if (!apiKey || !googleCx) {
    throw new Error("Missing SEARCH_API_KEY or GOOGLE_CSE_CX for Google Custom Search.");
  }
  const url = new URL("https://www.googleapis.com/customsearch/v1");
  url.searchParams.set("key", apiKey);
  url.searchParams.set("cx", googleCx);
  url.searchParams.set("q", query);
  url.searchParams.set("num", String(Math.min(Math.max(num, 1), 10)));

  const res = await fetch(url.toString());
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Google CSE HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  return (data.items || []).map((item) => ({
    title: item.title || "",
    link: item.link || "",
    snippet: item.snippet || ""
  }));
}

async function querySerperSearch(query, num) {
  if (!apiKey) {
    throw new Error("Missing SEARCH_API_KEY for Serper.");
  }
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: {
      "X-API-KEY": apiKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      q: query,
      num: Math.min(Math.max(num, 1), 20)
    })
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Serper HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  return (data.organic || []).map((item) => ({
    title: item.title || "",
    link: item.link || "",
    snippet: item.snippet || ""
  }));
}

async function runSearchQuery(query) {
  if (provider === "serper") {
    return querySerperSearch(query, resultsPerQuery);
  }
  if (provider === "google") {
    return queryGoogleCustomSearch(query, resultsPerQuery);
  }
  if (apiKey && googleCx) {
    return queryGoogleCustomSearch(query, resultsPerQuery);
  }
  if (apiKey) {
    return querySerperSearch(query, resultsPerQuery);
  }
  return [];
}

async function fetchPageHtmlPolite(targetUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(targetUrl, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
      }
    });
    const html = await res.text();
    return { status: res.status, html };
  } finally {
    clearTimeout(timer);
  }
}

function extractCandidatesFromHtml(html, baseUrl, activeAllowedDomains) {
  const results = [];
  if (!html) return results;

  const anchorRegex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRegex.exec(html)) !== null) {
    const rawHref = match[1];
    const innerHtml = match[2] || "";
    const plainText = cleanText(innerHtml.replace(/<[^>]+>/g, " "));

    let resolvedUrl = rawHref;
    try {
      resolvedUrl = new URL(rawHref, baseUrl).toString();
    } catch {
      continue;
    }

    const validLink = normalizeServerUrl(resolvedUrl, activeAllowedDomains);
    if (!validLink) continue;

    const title = cleanServerTitle(plainText);
    if (isJunkName(title)) continue;

    results.push({
      title,
      link: validLink,
      snippet: ""
    });
  }

  return results;
}

const seenList = readJson(seenFile, []);
const seenSet = new Set(seenList.map((x) => String(x).toLowerCase()));
const masterData = readJson(masterFile, []);

const categoryBuffers = new Map();
function getCategoryBuffer(fileName) {
  if (!categoryBuffers.has(fileName)) {
    const fullPath = path.join(outDir, fileName);
    categoryBuffers.set(fileName, {
      filePath: fullPath,
      items: readJson(fullPath, []),
      dirty: false
    });
  }
  return categoryBuffers.get(fileName);
}

let masterDirty = false;
let seenDirty = false;
let totalAdded = 0;
const collectedRawLog = [];

function addNormalizedRecord({ category, rawTitle, rawLink, rawSnippet, extraTags = [] }) {
  const activeDomains = getActiveAllowedDomains();
  const link = normalizeServerUrl(rawLink, activeDomains);
  if (!link) return false;

  const linkKey = canonicalLinkKey(link);
  if (!linkKey) return false;

  // Strict link-based deduplication
  if (seenSet.has(linkKey)) {
    return false;
  }

  const name = cleanServerTitle(rawTitle);
  if (isJunkName(name)) return false;

  const about = cleanText(rawSnippet || "");
  if (isBlockedContent(`${name} ${about} ${link} ${category}`)) return false;

  const catLower = cleanText(category || "other").toLowerCase();
  const targetFileName = getCategoryFileName(catLower);
  const catStore = getCategoryBuffer(targetFileName);

  seenSet.add(linkKey);
  seenList.push(linkKey);
  seenDirty = true;

  const { members, membersCount } = extractMembersFromText(`${name} ${about}`);
  const slug = makeSlug(name || link);
  const hostname = new URL(link).hostname.replace(/^www\./, "");

  const tags = Array.from(
    new Set([
      catLower,
      hostname,
      ...extraTags,
      ...name
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
    ])
  ).slice(0, 15);

  const record = {
    id: `${catLower}-${slug || masterData.length + 1}`,
    name,
    slug,
    category: catLower,
    tags,
    about,
    members,
    membersCount,
    link,
    sourceDomain: hostname,
    scrapedAt: new Date().toISOString()
  };

  catStore.items.push(record);
  catStore.dirty = true;

  masterData.push(record);
  masterDirty = true;
  totalAdded++;
  return true;
}

// 1. Seed / Direct Links Check (polite rate-limit delay)
for (const seed of config.seedLinks || []) {
  const seedUrl = cleanText(seed.url);
  if (!seedUrl) continue;

  const seedKey = canonicalLinkKey(seedUrl);
  const seedDomain = getDomainFromUrl(seedUrl);

  if ((seedKey && quarantinedLinkSet.has(seedKey)) || (seedDomain && disabledDomainSet.has(seedDomain))) {
    console.log(`Skipping quarantined/disabled seed link: ${seedUrl}`);
    continue;
  }

  const category = cleanText(seed.category || "other").toLowerCase();
  console.log(`Checking seed link [${category}] at polite pace (${delayMs}ms): ${seedUrl}`);

  try {
    const { status, html } = await fetchPageHtmlPolite(seedUrl);
    if (status === 403 || status === 429 || status === 503 || isVerificationOrChallenge(html)) {
      console.warn(`Verification/rate-limit challenge detected on ${seedUrl} (status=${status})`);
      recordLinkOutcome(seedUrl, {
        verification: true,
        extractedCount: 0,
        reason: `status ${status} or challenge page`
      });
      await sleep(backoffDelayMs);
      continue;
    }

    const activeDomains = getActiveAllowedDomains();
    const candidates = extractCandidatesFromHtml(html, seedUrl, activeDomains);
    let addedFromSeed = 0;

    for (const c of candidates) {
      collectedRawLog.push({
        source: "seedLink",
        category,
        seedUrl,
        title: c.title,
        link: c.link,
        snippet: c.snippet
      });
      if (
        addNormalizedRecord({
          category,
          rawTitle: c.title,
          rawLink: c.link,
          rawSnippet: c.snippet
        })
      ) {
        addedFromSeed++;
      }
    }

    recordLinkOutcome(seedUrl, {
      verification: false,
      extractedCount: candidates.length,
      reason: candidates.length > 0 ? "ok" : "0 server links extracted"
    });
    console.log(`Seed link checked: ${candidates.length} candidates, ${addedFromSeed} new added.`);
  } catch (err) {
    console.warn(`Fetch failed on seed link ${seedUrl}: ${err.message}`);
    recordLinkOutcome(seedUrl, {
      verification: false,
      extractedCount: 0,
      reason: err.message
    });
  }

  await sleep(delayMs);
}

// 2. Targeted Search Queries Across Active Allowed Domains
for (const target of config.searchTargets || []) {
  const category = cleanText(target.category || "other").toLowerCase();
  const activeDomains = getActiveAllowedDomains();

  for (const query of target.queries || []) {
    const queryMentionsDisabledDomain = Array.from(disabledDomainSet).some((d) =>
      query.toLowerCase().includes(d)
    );
    if (queryMentionsDisabledDomain) {
      console.log(`Skipping query for disabled domain: ${query}`);
      continue;
    }

    console.log(`Searching [${category}] at polite pace (${delayMs}ms): ${query}`);
    let hits = [];
    try {
      hits = await runSearchQuery(query);
    } catch (err) {
      console.error(`Search error for "${query}": ${err.message}`);
      await sleep(backoffDelayMs);
      continue;
    }

    let addedFromQuery = 0;
    for (const hit of hits) {
      collectedRawLog.push({
        source: "searchQuery",
        category,
        query,
        title: hit.title,
        link: hit.link,
        snippet: hit.snippet
      });

      const hitKey = canonicalLinkKey(hit.link);
      if (hitKey && quarantinedLinkSet.has(hitKey)) {
        continue;
      }

      if (isVerificationOrChallenge(`${hit.title} ${hit.snippet}`)) {
        recordLinkOutcome(hit.link, {
          verification: true,
          extractedCount: 0,
          reason: "search snippet indicates verification/challenge"
        });
        continue;
      }

      const validLink = normalizeServerUrl(hit.link, activeDomains);
      if (!validLink) continue;

      if (
        addNormalizedRecord({
          category,
          rawTitle: hit.title,
          rawLink: validLink,
          rawSnippet: hit.snippet
        })
      ) {
        addedFromQuery++;
      }
    }

    console.log(`Query complete: ${hits.length} search hits, ${addedFromQuery} new added.`);
    await sleep(delayMs);
  }
}

// 3. Optional Local Fallback File Processing
if (totalAdded === 0 && fs.existsSync(fallbackRawFile)) {
  const localHits = readJson(fallbackRawFile, []);
  if (Array.isArray(localHits) && localHits.length > 0) {
    console.log(`Processing ${localHits.length} items from local fallback: ${fallbackRawFile}`);
    for (const hit of localHits) {
      const hitKey = canonicalLinkKey(hit.link);
      if (hitKey && quarantinedLinkSet.has(hitKey)) continue;
      addNormalizedRecord({
        category: hit.category || "other",
        rawTitle: hit.name || hit.title,
        rawLink: hit.link,
        rawSnippet: hit.about || hit.snippet || "",
        extraTags: hit.tags || []
      });
    }
  }
}

if (collectedRawLog.length > 0) {
  writeJson(fallbackRawFile, collectedRawLog);
}

for (const [, store] of categoryBuffers.entries()) {
  if (store.dirty) {
    writeJson(store.filePath, store.items);
    console.log(`Updated ${store.filePath} (${store.items.length} total items)`);
  }
}

if (masterDirty) {
  writeJson(masterFile, masterData);
  console.log(`Updated ${masterFile} (${masterData.length} total items)`);
}

if (seenDirty) {
  writeJson(seenFile, seenList);
  console.log(`Updated ${seenFile} (${seenList.length} total seen links)`);
}

if (healthDirty) {
  writeJson(healthFile, healthState);
  console.log(
    `Updated ${healthFile} (quarantinedLinks=${healthState.quarantinedLinks.length}, disabledDomains=${healthState.disabledDomains.length})`
  );
}

console.log(`Run complete. Total new servers added: ${totalAdded}`);
  
