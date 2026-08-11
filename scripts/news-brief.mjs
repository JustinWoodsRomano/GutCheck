#!/usr/bin/env node
/**
 * News brief generator.
 *
 * Turns a restaurant name from a news alert into a reporting brief: which
 * licences match, what the city's records actually say, and — critically —
 * whether the location in the story is even inside Chicago's jurisdiction.
 *
 *   node scripts/news-brief.mjs "Gibsons"
 *   node scripts/news-brief.mjs "Gibsons" --json
 *
 * This automates the RESEARCH, not the writing. It exists because the failure
 * mode of an automated news pipeline is publishing a true-sounding sentence
 * about the wrong restaurant. The Gibsons oyster lawsuit (Aug 2026) is the
 * worked example: the restaurant in the story is in Oak Brook, which is DuPage
 * County and carries ZERO records in Chicago's dataset. A generator that
 * skipped that check would have written "Gibsons has a history of violations"
 * next to a story about a man in a coma, sourced from a different restaurant
 * in a different county. Hence COVERAGE WARNING, printed first and loudest.
 */

import { slugify } from "../lib/inspections.mjs";

const SOCRATA = "https://data.cityofchicago.org/resource/4ijn-s7e5.json";
const SITE = "https://www.gutcheckchicago.com";

const GRADED = new Set(["Pass", "Fail", "Pass w/ Conditions"]);

// The site only builds /r/ pages from inspections on or after this date.
const CUTOFF = "2022-01-01";

// Severity bands, inferred from the code's position on the city's inspection
// form. The dataset publishes no severity field. Mirrors lib/violations.mjs.
function severityOf(code) {
  if (code <= 29) return "PRIORITY";
  if (code <= 44) return "PRIORITY FOUNDATION";
  return "CORE";
}

async function soda(params) {
  const url = `${SOCRATA}?${new URLSearchParams(params)}`;
  const res = await fetch(url, { headers: { "User-Agent": "gutcheck-news-brief" } });
  if (!res.ok) throw new Error(`Socrata ${res.status}: ${await res.text()}`);
  return res.json();
}

/** Every record whose DBA or AKA name contains the search term. */
async function findRecords(term) {
  const t = term.toUpperCase().replace(/'/g, "''");
  return soda({
    $select: "dba_name,aka_name,address,city,zip,license_,inspection_date,inspection_type,results,violations,facility_type,latitude,longitude",
    $where: `upper(dba_name) like '%${t}%' OR upper(aka_name) like '%${t}%'`,
    $order: "inspection_date DESC",
    $limit: "400",
  });
}

/**
 * Group by BUSINESS (name + address), not by raw licence.
 *
 * A single restaurant routinely holds several licence numbers at one address —
 * renewals, a second licence for the bar, a retail-food licence. Grouping by
 * licence splits one restaurant into several thin entries and, worse, produces
 * /r/ URLs that 404: the site keys each business to its LOWEST licence number
 * (lib/inspections.mjs, `licenseCandidates.sort(numeric)[0]`), so only that one
 * has a page. Gibsons Italia has three licences and exactly one live page.
 */
function groupByBusiness(rows) {
  const out = new Map();
  for (const r of rows) {
    const lic = (r.license_ || "").trim();
    if (!lic || lic === "0") continue;
    const key = `${(r.dba_name || "").trim().toUpperCase()}|${(r.address || "").trim().toUpperCase()}`;
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(r);
  }
  for (const [, v] of out) v.sort((a, b) => (a.inspection_date < b.inspection_date ? 1 : -1));
  return out;
}

/**
 * Same licence-selection rule the site uses, so the URL actually resolves.
 *
 * Two subtleties, both learned from 404s:
 *  - Only licences appearing in POST-CUTOFF rows are candidates. A location
 *    that changed hands keeps its dead 1980s licence in the history; that
 *    licence sorts lowest and would otherwise win, pointing at a page that
 *    was never built. (Lou Malnati's, 439 N Wells: dead 83595 vs live 2341854.)
 *  - Among the survivors the site takes the numerically lowest.
 */
function chosenLicense(rows) {
  const candidates = rows
    .filter((r) => r.inspection_date.slice(0, 10) >= CUTOFF)
    .map((r) => (r.license_ || "").trim())
    .filter((l) => l && l !== "0");
  return candidates.sort((a, b) =>
    String(a).localeCompare(String(b), undefined, { numeric: true })
  )[0];
}

/**
 * Reconstructs the /r/ slug the site generated — or null if no page exists.
 *
 * The site only builds pages for businesses with at least one GRADED
 * inspection on or after CUTOFF (2022-01-01). Two categories fail this:
 * restaurants that closed years ago, and locations that have only been
 * inspected pre-opening ("Not Ready", "No Entry"), which carry no grade.
 * Emitting a URL for either produces a 404 in a reporter's inbox.
 */
function pageUrl(rows) {
  const hasGradedSinceCutoff = rows.some(
    (r) => GRADED.has(r.results) && r.inspection_date.slice(0, 10) >= CUTOFF
  );
  if (!hasGradedSinceCutoff) return null;
  const name = rows[0].dba_name || rows[0].aka_name || "";
  return `${SITE}/r/${slugify(name)}-${chosenLicense(rows)}`;
}

/** Only cites violations we can actually characterise. */
function parseViolations(text) {
  if (!text) return [];
  return text
    .split("|")
    .map((chunk) => {
      const m = /^\s*(\d{1,2})\.\s*(.+?)\s*-\s*Comments:\s*(.*)$/s.exec(chunk.trim());
      if (!m) return null;
      const code = Number(m[1]);
      return {
        code,
        severity: severityOf(code),
        title: m[2].replace(/\s+/g, " ").trim(),
        comment: m[3].replace(/\s+/g, " ").trim(),
      };
    })
    .filter(Boolean);
}

async function brief(term) {
  const rows = await findRecords(term);
  const groups = groupByBusiness(rows);

  // Anything outside Chicago proper is invisible to this dataset. Suburbs are
  // inspected by county or municipal departments that do not publish here.
  const cities = new Set(rows.map((r) => (r.city || "").trim().toUpperCase()).filter(Boolean));
  const nonChicago = [...cities].filter((c) => c !== "CHICAGO");

  const locations = [];
  for (const [, recs] of groups) {
    const graded = recs.filter((r) => GRADED.has(r.results));
    const fails = graded.filter((r) => r.results === "Fail");
    const conds = graded.filter((r) => r.results === "Pass w/ Conditions");

    // Priority violations are the only ones worth putting in front of a
    // reporter unprompted -- core violations are near-universal and would
    // make every restaurant in Chicago look alarming.
    const notable = [];
    for (const r of recs) {
      for (const v of parseViolations(r.violations)) {
        if (v.severity === "PRIORITY") {
          notable.push({ date: r.inspection_date.slice(0, 10), result: r.results, ...v });
        }
      }
    }

    locations.push({
      license: chosenLicense(recs),
      allLicenses: [...new Set(recs.map((r) => (r.license_ || "").trim()).filter((l) => l && l !== "0"))],
      name: recs[0].dba_name,
      address: (recs[0].address || "").trim(),
      city: (recs[0].city || "").trim(),
      facilityType: recs[0].facility_type,
      url: pageUrl(recs),
      totalInspections: graded.length,
      fails: fails.length,
      passWithConditions: conds.length,
      failRate: graded.length ? Math.round((fails.length / graded.length) * 100) : null,
      latest: graded[0] ? { date: graded[0].inspection_date.slice(0, 10), result: graded[0].results } : null,
      firstSeen: graded.length ? graded[graded.length - 1].inspection_date.slice(0, 10) : null,
      priorityViolations: notable.slice(0, 8),
    });
  }

  locations.sort((a, b) => b.totalInspections - a.totalInspections);

  const gradedAll = rows.filter((r) => GRADED.has(r.results));
  return {
    term,
    generatedAt: new Date().toISOString(),
    coverage: {
      chicagoRecords: rows.length,
      matchedLicenses: locations.length,
      // Reporters must be told this explicitly, every time.
      warning:
        rows.length === 0
          ? `NO RECORDS. "${term}" does not appear in Chicago's inspection dataset. If the story concerns a suburb (Oak Brook, Evanston, Cicero, Oak Park...), it is outside this data entirely — those are county or municipal jurisdictions that do not publish here. Do not write about it from this dataset.`
          : `Chicago city limits only. This dataset covers NO suburbs. Confirm the location in the story is one of the addresses below before writing anything.`,
      nonChicagoCitiesSeen: nonChicago,
    },
    totals: {
      gradedInspections: gradedAll.length,
      fails: gradedAll.filter((r) => r.results === "Fail").length,
      passWithConditions: gradedAll.filter((r) => r.results === "Pass w/ Conditions").length,
    },
    locations,
  };
}

function render(b) {
  const L = [];
  L.push(`NEWS BRIEF — "${b.term}"`);
  L.push(`generated ${b.generatedAt}`);
  L.push("");
  L.push("!! COVERAGE WARNING");
  L.push(`   ${b.coverage.warning}`);
  if (b.coverage.nonChicagoCitiesSeen.length) {
    L.push(`   Non-Chicago city values in matched rows: ${b.coverage.nonChicagoCitiesSeen.join(", ")}`);
  }
  L.push("");

  if (!b.locations.length) {
    L.push("No licensed Chicago locations matched. Nothing to write from this data.");
    return L.join("\n");
  }

  L.push(
    `TOTALS ACROSS ${b.locations.length} CHICAGO LOCATION(S): ` +
      `${b.totals.gradedInspections} graded inspections, ${b.totals.fails} fail, ` +
      `${b.totals.passWithConditions} pass w/ conditions`
  );
  L.push("");

  for (const loc of b.locations) {
    L.push(`--- ${loc.name} — ${loc.address}, ${loc.city}`);
    L.push(`    licence ${loc.license} · ${loc.facilityType || "?"}`);
    L.push(
      `    ${loc.totalInspections} graded inspections since ${loc.firstSeen} · ` +
        `${loc.fails} fail (${loc.failRate}%) · ${loc.passWithConditions} pass w/ conditions`
    );
    if (loc.latest) L.push(`    latest: ${loc.latest.date} -> ${loc.latest.result}`);
    L.push(loc.url ? `    page: ${loc.url}` : `    page: NONE — no graded inspection since ${CUTOFF} (closed, or never opened). Not on the site.`);
    if (loc.priorityViolations.length) {
      L.push(`    PRIORITY violations (most severe tier):`);
      for (const v of loc.priorityViolations) {
        L.push(`      ${v.date} [${v.result}] #${v.code} ${v.title}`);
        if (v.comment) L.push(`         "${v.comment.slice(0, 200)}"`);
      }
    } else {
      L.push(`    No priority-tier violations on record.`);
    }
    L.push("");
  }

  L.push("BEFORE PUBLISHING:");
  L.push("  1. Is the location in the story listed above? If not, STOP.");
  L.push("  2. Verify each /r/ link resolves — slugs collide and get suffixed.");
  L.push("  3. State what the record says. Never assert it caused an illness.");
  L.push("  4. Cite the originating outlet and link to it.");
  return L.join("\n");
}

const args = process.argv.slice(2);
const term = args.find((a) => !a.startsWith("--"));
if (!term) {
  console.error('Usage: node scripts/news-brief.mjs "Restaurant Name" [--json]');
  process.exit(1);
}
const b = await brief(term);
console.log(args.includes("--json") ? JSON.stringify(b, null, 2) : render(b));
