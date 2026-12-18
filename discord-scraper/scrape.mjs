import fs from "fs";
import path from "path";
import { chromium } from "playwright";

const baseDir = path.resolve("discord-scraper");
const configPath = path.join(baseDir, "targets.json");
const outDir = path.join(baseDir, "output");
const stateDir = path.join(baseDir, "state");

fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const maxPagesCap = Number(config.maxPagesPerTarget || 250);
const pagesPerRun = Number(process.env.PAGES_PER_RUN || config.pagesPerRun || 30);
const delayMs = Number(config.delayMs || 2000);
const maxEmptyPages = Number(config.maxConsecutiveEmptyPages || 3);
const blockedKeywords = (config.blockedKeywords || []).map((k) => String(k).toLowerCase());
const categoryMap = config.categoryMap || {};

const seenFile = path.join(stateDir, "seen_links.json");
const progressFile = path.join(stateDir, "progress.json");
const masterFile = path.join(outDir, "all_servers.json");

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

function parseCount(rawStr) {
  if (!rawStr) return null;
  const cleaned = String(rawStr).trim().toUpperCase().replace(/,/g, "");
  const m = cleaned.match(/^([\d.]+)([KMB])?$/);
  if (!m) return null;
  const num = parseFloat(m[1]);
  if (Number.isNaN(num)) return null;
  const mult =
    m[2] === "K" ? 1000 : m[2] === "M" ? 1000000 : m[2] === "B" ? 1e9 : 1;
  return Math.round(num * mult);
}

function normalizeLink(rawHref, baseUrl = "https://discord.com") {
  if (!rawHref) return null;
  const h = String(rawHref).trim();
  if (!h || h === "#" || h.startsWith("javascript:") || h.startsWith("mailto:")) return null;
  try {
    const u = new URL(h, baseUrl);
    if (!["http:", "https:"].includes(u.protocol)) return null;
    u.hash = "";
    u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    if (u.pathname === "/servers") return null;
    return u.toString();
  } catch {
    return null;
  }
}

function isBlocked(blob) {
  const lower = String(blob || "").toLowerCase();
  return blockedKeywords.some((kw) => kw && lower.includes(kw));
}

function isJunkName(name) {
  const s = cleanText(name);
  if (!s || s.length < 2) return true;
  if (/^[\d,\s.]+[KMB]?$/i.test(s)) return true;
  if (/^(discoverable servers|back|next|all|gaming|music|education|science & tech|entertainment)$/i.test(s)) {
    return true;
  }
  return false;
}

function getCategoryFileName(category) {
  const normalized = cleanText(category).toLowerCase();
  return categoryMap[normalized] || "other.json";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const seenList = readJson(seenFile, []);
const seenSet = new Set(seenList.map((x) => String(x).toLowerCase()));
const progressState = readJson(progressFile, {});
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
let progressDirty = false;
let totalAdded = 0;

async function selectDropdownCategory(page, label) {
  if (!label || label.toLowerCase() === "all") return;
  try {
    const trigger = page.locator("button, [role='combobox'], [role='listbox'], select").filter({
      hasText: /\b(All|Gaming|Music|Education|Science|Entertainment)\b/i
    }).first();

    if (await trigger.count()) {
      const tagName = await trigger.evaluate((el) => el.tagName.toLowerCase());
      if (tagName === "select") {
        await trigger.selectOption({ label });
        await sleep(1200);
        return;
      }
      await trigger.click();
      await sleep(500);
      const option = page.getByRole("option", { name: new RegExp(`^${label}$`, "i") }).first();
      if (await option.count()) {
        await option.click();
        await sleep(1200);
        return;
      }
      const textOption = page.locator("div, li, button, span").filter({
        hasText: new RegExp(`^\\s*${label}\\s*$`, "i")
      }).last();
      if (await textOption.count()) {
        await textOption.click();
        await sleep(1200);
      }
    }
  } catch (err) {
    console.warn(`Category filter "${label}" note: ${err.message}`);
  }
}

async function advancePagination(page, targetPageNum) {
  // Try clicking "Next" button or target page number button if present
  try {
    const nextBtn = page.getByRole("button", { name: /next/i }).or(page.locator("button:has-text('Next'), a:has-text('Next')")).first();
    if (await nextBtn.count()) {
      const disabled = await nextBtn.isDisabled().catch(() => false);
      if (!disabled) {
        await nextBtn.click();
        await sleep(delayMs);
        return true;
      }
    }

    const pageBtn = page.locator("button, a").filter({
      hasText: new RegExp(`^\\s*${targetPageNum}\\s*$`)
    }).first();
    if (await pageBtn.count()) {
      await pageBtn.click();
      await sleep(delayMs);
      return true;
    }
  } catch {
    // Fallback to URL navigation
  }

  const baseUrl = "https://discord.com/servers";
  await page.goto(`${baseUrl}?page=${targetPageNum}`, {
    waitUntil: "domcontentloaded",
    timeout: 45000
  });
  await sleep(delayMs);
  return true;
}

const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-setuid-sandbox"]
});

const context = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  userAgent:
    "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
});

const page = await context.newPage();

try {
  for (const target of config.targets || []) {
    const category = cleanText(target.category || "other").toLowerCase();
    const dropdownLabel = cleanText(target.dropdownLabel || "All");
    const targetUrl = cleanText(target.url || "https://discord.com/servers");
    const targetKey = `${category}:${dropdownLabel.toLowerCase()}`;
    const targetFileName = getCategoryFileName(category);
    const catStore = getCategoryBuffer(targetFileName);

    const prevProg = progressState[targetKey] || { nextPage: 1, completedCycles: 0 };
    let startPage = Number(prevProg.nextPage || 1);
    if (startPage < 1 || startPage > maxPagesCap) startPage = 1;

    const endPage = Math.min(maxPagesCap, startPage + pagesPerRun - 1);
    console.log(
      `\n=== Target [${category} | filter="${dropdownLabel}" -> ${targetFileName}] pages ${startPage}..${endPage} (cap ${maxPagesCap}) ===`
    );

    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
    await sleep(delayMs);
    await selectDropdownCategory(page, dropdownLabel);

    if (startPage > 1) {
      await page.goto(`${targetUrl}?page=${startPage}`, {
        waitUntil: "domcontentloaded",
        timeout: 45000
      });
      await sleep(delayMs);
      await selectDropdownCategory(page, dropdownLabel);
    }

    let consecutiveEmpty = 0;
    let lastPageProcessed = startPage - 1;
    let reachedEnd = false;

    for (let p = startPage; p <= endPage; p++) {
      if (p > startPage) {
        await advancePagination(page, p);
      }

      // Scroll slightly to trigger lazy-loaded server cards
      await page.evaluate(async () => {
        window.scrollTo(0, document.body.scrollHeight * 0.6);
      });
      await sleep(700);

      const cards = await page.evaluate(() => {
        const allEls = Array.from(document.querySelectorAll("div, article, li, a"));
        const matches = allEls.filter((el) => {
          const txt = (el.innerText || "").trim();
          if (txt.length < 15 || txt.length > 2000) return false;
          const hasMembers = /\b\d[\d,.]*[KMB]?\s+members?\b/i.test(txt);
          const hasOnline = /\b\d[\d,.]*[KMB]?\s+online\b/i.test(txt);
          return hasMembers && hasOnline;
        });

        // Keep innermost card containers
        const leafCards = matches.filter(
          (el) => !matches.some((other) => other !== el && el.contains(other))
        );

        return leafCards.map((card) => {
          const fullText = (card.innerText || "").trim();
          const lines = fullText
            .split("\n")
            .map((l) => l.replace(/\s+/g, " ").trim())
            .filter(Boolean);

          const onlineMatch = fullText.match(/\b(\d[\d,.]*[KMB]?)\s+online\b/i);
          const membersMatch = fullText.match(/\b(\d[\d,.]*[KMB]?)\s+members?\b/i);

          const headingEl = card.querySelector("h1, h2, h3, h4, [class*='title'], [class*='name']");
          let name = headingEl ? headingEl.innerText.replace(/\s+/g, " ").trim() : "";

          if (!name) {
            name =
              lines.find(
                (l) =>
                  !/\bonline\b/i.test(l) &&
                  !/\bmembers?\b/i.test(l) &&
                  !/^[\d,\s.]+[KMB]?$/i.test(l) &&
                  l.length >= 2 &&
                  l.length <= 120
              ) || "";
          }

          const verified = Boolean(
            card.querySelector("[class*='verified'], [aria-label*='Verified' i], svg[class*='verified' i]")
          );

          const linkEl = card.matches?.("a[href]")
            ? card
            : card.querySelector("a[href]");
          const href = linkEl ? linkEl.getAttribute("href") : null;

          const aboutLines = lines.filter((l) => {
            if (l === name) return false;
            if (/\b\d[\d,.]*[KMB]?\s+online\b/i.test(l)) return false;
            if (/\b\d[\d,.]*[KMB]?\s+members?\b/i.test(l)) return false;
            if (/^[\d,\s.]+[KMB]?$/i.test(l)) return false;
            return true;
          });

          return {
            name,
            about: aboutLines.join(" ").trim(),
            online: onlineMatch ? onlineMatch[1] : null,
            members: membersMatch ? membersMatch[1] : null,
            verified,
            href
          };
        });
      });

      lastPageProcessed = p;

      if (!cards.length) {
        consecutiveEmpty++;
        console.log(`Page ${p}: 0 server cards found (empty streak: ${consecutiveEmpty}/${maxEmptyPages})`);
        if (consecutiveEmpty >= maxEmptyPages) {
          reachedEnd = true;
          break;
        }
        continue;
      }

      consecutiveEmpty = 0;
      let pageAdded = 0;

      for (const c of cards) {
        const name = cleanText(c.name);
        if (isJunkName(name)) continue;

        const about = cleanText(c.about);
        const link = normalizeLink(c.href, targetUrl);
        const dedupKey = (link || `discord-servers:${category}:${name.toLowerCase()}`).toLowerCase();

        if (seenSet.has(dedupKey)) continue;
        if (isBlocked(`${name} ${about} ${category}`)) continue;

        seenSet.add(dedupKey);
        seenList.push(dedupKey);
        seenDirty = true;

        const slug = makeSlug(name);
        const onlineCount = parseCount(c.online);
        const membersCount = parseCount(c.members);

        const tags = Array.from(
          new Set([
            category,
            dropdownLabel.toLowerCase(),
            ...name
              .toLowerCase()
              .split(/[^a-z0-9]+/)
              .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
          ])
        ).slice(0, 15);

        const record = {
          id: `${category}-${slug || masterData.length + 1}`,
          name,
          slug,
          category,
          tags,
          about,
          online: c.online || null,
          onlineCount,
          members: c.members || null,
          membersCount,
          verified: Boolean(c.verified),
          link,
          sourceDomain: "discord.com",
          page: p,
          scrapedAt: new Date().toISOString()
        };

        catStore.items.push(record);
        catStore.dirty = true;

        masterData.push(record);
        masterDirty = true;

        pageAdded++;
        totalAdded++;
      }

      console.log(`Page ${p}: ${cards.length} cards seen, ${pageAdded} new servers added.`);
      await sleep(delayMs);
    }

    // Update checkpoint for next run
    let nextPage = lastPageProcessed + 1;
    let completedCycles = Number(prevProg.completedCycles || 0);

    if (reachedEnd || nextPage > maxPagesCap) {
      nextPage = 1;
      completedCycles += 1;
    }

    progressState[targetKey] = {
      category,
      dropdownLabel,
      lastPageProcessed,
      nextPage,
      maxPagesCap,
      completedCycles,
      updatedAt: new Date().toISOString()
    };
    progressDirty = true;
  }
} finally {
  await browser.close();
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
  console.log(`Updated ${seenFile} (${seenList.length} total seen keys)`);
}

if (progressDirty) {
  writeJson(progressFile, progressState);
  console.log(`Updated ${progressFile}`);
}

console.log(`\nRun complete. Total new servers added: ${totalAdded}`);
      
