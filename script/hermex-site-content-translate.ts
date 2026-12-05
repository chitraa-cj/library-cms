/**
 * Hermex (Gemini) → translate the Varidhi site's own content into every site language,
 * BEFORE (and independently of) verse translation:
 *
 *   1. ui         UI / navigation strings missing from Varidhi's translations.ts
 *   1b. static    hard-coded English in Varidhi's components (home page, book landing
 *                 pages, breadcrumbs, sidebar …), extracted from the source; Varidhi swaps
 *                 it on screen (useDomTranslation in lib/site-translations.ts)
 *   2. names      grantha names, authors, ṭīkā names, categories, acharya names/dates,
 *                 work titles, mutt names/aliases/locations, mutt page labels
 *   3. hierarchy  section titles (adhyāya / khaṇḍa / pāda … at any depth)
 *   4. long       grantha introductions, acharya biographies, mutt notes/overview/history
 *
 * Output: the `site_translations` table in the CMS database (ekatmadham), one row per
 * (locale, kind "ui"|"text", English source). Varidhi's server reads it (GET
 * /i18n/<code>.json → { ui: {key: …}, text: {English: …} }) only for the language a reader
 * picks, so a translation is live as soon as its row is written — no Varidhi deploy.
 * The table is also the checkpoint: a rerun only asks Gemini for what is missing, so it
 * is safe to stop and restart at any time, from the Mac or the server alike.
 *
 * Usage:
 *   npm run hermex:site-content                          # everything, all languages
 *   npm run hermex:site-content -- --phases ui,names     # only some phases
 *   npm run hermex:site-content -- --langs hi,kn,ta      # only some languages
 *   npm run hermex:site-content -- --dry-run             # count what is missing, no Gemini
 *   npm run hermex:site-content -- --headed
 *   npm run hermex:site-content -- --dry-run --json     # + a machine-readable "@@PLAN {…}" line
 *
 * Exits 1 when any batch failed, so the portal's translation queue retries the item.
 * A Varidhi checkout is still read for its source strings (UI keys, mutts, page text).
 *
 * Options: --varidhi <repo dir> (default $VARIDHI_REPO, ../Sacred-Script-Hub, else ../library), --batch-chars 3000,
 *          --langs-per-prompt 4. Reads Strapi (STRAPI_URL/STRAPI_API_TOKEN) and the
 *          acharya_profiles table (DATABASE_URL) — read-only. Run big jobs from the Mac,
 *          not EC2 (Gemini refuses large prompts from the datacenter IP).
 */
import "../server/env";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { pool } from "../server/db";
import { runHermexWithRetry } from "./lib/hermex-grantha-sync";

type Phase = "ui" | "static" | "names" | "hierarchy" | "long";
const PHASES: Phase[] = ["ui", "static", "names", "hierarchy", "long"];

/** Varidhi locale code → language name Gemini is asked for (and answers under). */
const LANGUAGE_NAMES: Record<string, string> = {
  hi: "Hindi", sa: "Sanskrit", kn: "Kannada", te: "Telugu", ta: "Tamil", ml: "Malayalam",
  mr: "Marathi", gu: "Gujarati", bn: "Bengali", pa: "Punjabi", or: "Odia", as: "Assamese",
  ne: "Nepali", ur: "Urdu", sd: "Sindhi", ks: "Kashmiri", kok: "Konkani", mni: "Manipuri",
  bho: "Bhojpuri", si: "Sinhala", bo: "Tibetan", my: "Burmese",
  de: "German", fr: "French", es: "Spanish", pt: "Portuguese", it: "Italian", nl: "Dutch",
  pl: "Polish", sv: "Swedish", el: "Greek", ru: "Russian", uk: "Ukrainian", tr: "Turkish",
  az: "Azerbaijani", ku: "Kurdish", fa: "Persian", ar: "Arabic", arz: "Egyptian_Arabic",
  he: "Hebrew", am: "Amharic", sw: "Swahili", ha: "Hausa", pcm: "Nigerian_Pidgin",
  zh: "Mandarin", ja: "Japanese", ko: "Korean", th: "Thai", vi: "Vietnamese",
  id: "Indonesian", ms: "Malay", mn: "Mongolian",
};

const CONTEXT =
  "The source is a NUMBERED LIST of separate items from a Vedanta scripture library website " +
  "(names of texts, people and places, section titles, labels, and descriptive passages). " +
  "Translate EVERY item. Keep each item's marker line exactly as given ([[1]], [[2]], …) on its own line, " +
  "followed by that item's translation, in the same order, inside each language block. Never merge, skip or add items. " +
  "Proper names of texts, acharyas, places and Sanskrit terms: transliterate into the target script " +
  "(for Latin-script languages keep the original spelling) rather than translating them literally.";

// ─────────────────────────────────────────────────────────────── args
function parseArgs(argv: string[]) {
  const val = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const list = (flag: string) => val(flag)?.split(",").map((s) => s.trim()).filter(Boolean);
  const phases = (list("--phases") ?? PHASES) as Phase[];
  for (const p of phases) if (!PHASES.includes(p)) throw new Error(`Unknown phase "${p}" (use ${PHASES.join(",")})`);
  const langs = list("--langs") ?? Object.keys(LANGUAGE_NAMES);
  for (const l of langs) if (!LANGUAGE_NAMES[l]) throw new Error(`Unknown language code "${l}"`);
  return {
    phases,
    langs,
    varidhi: varidhiDir(val("--varidhi")),
    dryRun: argv.includes("--dry-run"),
    json: argv.includes("--json"),
    headless: argv.includes("--headed") ? false : undefined,
    batchChars: Number(val("--batch-chars") ?? 3000),
    langsPerPrompt: Number(val("--langs-per-prompt") ?? 4),
  };
}

/** Mac layout: ../Sacred-Script-Hub. EC2 layout: ~/library/{library-cms,library}. */
function varidhiDir(flag: string | undefined): string {
  if (flag ?? process.env.VARIDHI_REPO) return path.resolve(flag ?? process.env.VARIDHI_REPO!);
  const candidates = ["Sacred-Script-Hub", "library"].map((d) => path.join(process.cwd(), "..", d));
  return candidates.find((d) => fs.existsSync(path.join(d, "client", "src", "lib", "translations.ts"))) ?? candidates[0];
}

// ─────────────────────────────────────────────────────────────── sources
const clean = (s: unknown): string => (typeof s === "string" ? s.trim() : "");

/** Same flattening Varidhi's server applies to IntroductionToTextEnglish (server/strapi.ts). */
function richTextToString(blocks: any): string {
  if (!Array.isArray(blocks)) return "";
  return blocks.map((b: any) => b?.children?.map((c: any) => c?.text ?? "").join("") || "").join("\n").trim();
}

async function strapiAll(pathAndQuery: string): Promise<any[]> {
  const base = (process.env.STRAPI_URL || "").replace(/\/+$/, "");
  const token = process.env.STRAPI_API_TOKEN || "";
  if (!base) throw new Error("STRAPI_URL is not set");
  const out: any[] = [];
  for (let page = 1; ; page++) {
    const sep = pathAndQuery.includes("?") ? "&" : "?";
    const res = await fetch(`${base}${pathAndQuery}${sep}pagination[page]=${page}&pagination[pageSize]=100`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw new Error(`Strapi ${pathAndQuery} → ${res.status} ${(await res.text()).slice(0, 200)}`);
    const json: any = await res.json();
    out.push(...(json.data ?? []));
    if (page >= (json.meta?.pagination?.pageCount ?? 1)) return out;
  }
}

type Sources = { ui: Map<string, string>; text: Record<Exclude<Phase, "ui">, Set<string>> };

async function collectSources(varidhi: string): Promise<{ sources: Sources; uiByLocale: Record<string, Record<string, string>>; staticMaps: Record<string, Record<string, string>>[] }> {
  const lib = (f: string) => import(pathToFileURL(path.join(varidhi, "client", "src", "lib", f)).href);
  const [{ translations }, content, { MUTT_SECTIONS, MUTT_PAGE_LABELS = [] }, { MUTT_DETAILS }] = await Promise.all([
    lib("translations.ts"),
    lib("content-translations.ts"),
    lib("advaita-mutts.ts"),
    lib("advaita-mutt-details.ts"),
  ]);

  const text: Sources["text"] = { static: extractStaticStrings(varidhi), names: new Set(), hierarchy: new Set(), long: new Set() };
  const add = (phase: keyof Sources["text"], s: unknown) => {
    const t = clean(s);
    if (t && /\p{L}/u.test(t)) text[phase].add(t);
  };

  // Grantha names, authors, ṭīkās, categories, introductions.
  const granthas = await strapiAll(
    "/api/granthas?fields[0]=GranthaName&fields[1]=BhashyamAuthor&fields[2]=GranthaType&fields[3]=IntroductionToTextEnglish&fields[4]=BhashyamName" +
      "&populate[teekas][fields][0]=TeekaName&populate[teekas][fields][1]=TeekaAuthor",
  );
  for (const g of granthas) {
    add("names", g.GranthaName);
    add("names", g.BhashyamAuthor);
    add("names", g.BhashyamName);
    add("names", g.GranthaType);
    for (const t of g.teekas ?? []) {
      add("names", t.TeekaName);
      add("names", t.TeekaAuthor);
    }
    add("long", richTextToString(g.IntroductionToTextEnglish));
  }

  // Hierarchy titles at every depth.
  for (const s of await strapiAll("/api/sections?fields[0]=title")) add("hierarchy", s.title);

  // Acharyas (CMS database, read-only).
  {
    const { rows } = await pool.query(
      "select name_display, name_iast, dates, category, biography, works_list from acharya_profiles",
    );
    for (const a of rows) {
      add("names", a.name_display || a.name_iast);
      add("names", a.dates);
      add("names", a.category);
      for (const w of a.works_list ?? []) {
        add("names", w?.title);
        add("long", w?.remarks);
      }
      for (const sec of a.biography ?? []) {
        add("names", sec?.heading);
        for (const p of sec?.paragraphs ?? []) add("long", p);
      }
    }
  }

  // Mutts (static content in Varidhi).
  for (const label of MUTT_PAGE_LABELS) add("names", label);
  for (const sec of MUTT_SECTIONS) {
    add("names", sec.title);
    add("long", sec.description);
    for (const m of sec.mutts) {
      add("names", m.name);
      add("names", m.aliases);
      add("names", m.location);
      add("long", m.note);
    }
  }
  for (const d of Object.values<any>(MUTT_DETAILS)) {
    add("long", d.overview);
    add("long", d.history);
    for (const h of d.highlights ?? []) add("long", h);
    for (const [k, v] of Object.entries(d.facts ?? {})) add(k === "address" || k === "currentHeadAsOf" ? "names" : "long", v);
  }

  // A string already in an earlier phase is not translated again later.
  for (const t of text.static) { text.names.delete(t); text.hierarchy.delete(t); text.long.delete(t); }
  for (const t of text.names) { text.hierarchy.delete(t); text.long.delete(t); }
  for (const t of text.hierarchy) text.long.delete(t);

  const staticMaps = [
    content.bookTitleTranslations, content.bookAuthorTranslations, content.bookCategoryTranslations,
    content.bookDescriptionTranslations, content.chapterTitleTranslations, content.sectionTitleTranslations,
    content.verseSectionTitleTranslations,
  ];
  return { sources: { ui: new Map(Object.entries(translations.en as Record<string, string>)), text }, uiByLocale: translations, staticMaps };
}

// ─────────────────────────────────────────────────────────────── static strings
/**
 * Visible English hard-coded in Varidhi's client source: JSX text, string children,
 * placeholder/title/aria-label/alt attributes, and display strings inside data objects
 * (landing pages, catalog, mutts). Keys are whitespace-collapsed, exactly as the on-screen
 * swap looks them up. Heuristics drop class names, ids, URLs and code-ish strings.
 */
const NON_DISPLAY_PROPS = new Set([
  "className", "id", "key", "href", "src", "path", "slug", "icon", "color", "variant", "type", "url", "testId",
  "data-testid", "to", "value", "lang", "code", "locale", "bookId", "categoryId", "subCategoryId", "labelKey",
  "devanagariTitle", "sanskrit", "iast", "devanagari", "font", "bg", "gradient", "accent", "image", "img", "route",
  "name", "aliases", "keywords", "searchTerms", "style", "border", "width", "height",
]);
const DISPLAY_ATTRS = new Set(["placeholder", "title", "aria-label", "alt", "label", "description"]);

function extractStaticStrings(varidhi: string): Set<string> {
  const root = path.join(varidhi, "client", "src");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== "ui") walk(p); // shadcn primitives: no copy of ours
      } else if (/\.tsx?$/.test(e.name) && !/translations|\.test\./.test(e.name)) files.push(p);
    }
  };
  walk(root);

  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const cssLike = (s: string) => {
    const toks = s.split(" ");
    return toks.filter((t) => /^[!a-z0-9:\-\/\[\]\.%#()_]+$/.test(t) && /[-:]/.test(t)).length >= Math.max(1, toks.length / 2);
  };
  const display = (raw: string, fromJsxText: boolean) => {
    const s = norm(raw);
    if (s.length < 2 || s.length > 4000 || !/[A-Za-z]{2}/.test(s)) return false;
    if (/[\u0900-\u097F]/.test(s) || /^(https?:|\/|#|data:|@)/.test(s) || /^[A-Z_0-9]+$/.test(s)) return false;
    if (cssLike(s) || /\d(px|rem|em|ms)\b/.test(s)) return false;
    // A lone lowercase word is a key/identifier; lowercase-only phrases outside JSX are search aliases.
    if (!/\s/.test(s) && !/^[A-Z]/.test(s)) return false;
    if (!fromJsxText && !/[A-Z]/.test(s)) return false;
    return true;
  };

  const out = new Set<string>();
  for (const f of files) {
    const src = ts.createSourceFile(f, fs.readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (n: ts.Node) => {
      if (ts.isJsxText(n)) {
        if (display(n.text, true)) out.add(norm(n.text));
      } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
        const p = n.parent;
        let take = false;
        if (ts.isJsxAttribute(p)) take = DISPLAY_ATTRS.has(p.name.getText());
        else if (ts.isJsxExpression(p)) take = !ts.isJsxAttribute(p.parent);
        else if (ts.isPropertyAssignment(p) && p.initializer === n) take = !NON_DISPLAY_PROPS.has(p.name.getText().replace(/["']/g, ""));
        else if (ts.isArrayLiteralExpression(p)) take = /\s/.test(n.text);
        else if (ts.isConditionalExpression(p) || ts.isBinaryExpression(p)) take = /\s/.test(n.text) && /^[A-Z]/.test(n.text);
        if (take && display(n.text, false)) out.add(norm(n.text));
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────── output (ekatmadham)
type SiteDict = { ui: Record<string, string>; text: Record<string, string> };
type Kind = keyof SiteDict;
type Row = { kind: Kind; source: string; translation: string };

async function ensureTable(): Promise<void> {
  await pool.query(`
    create table if not exists site_translations (
      locale text not null,
      kind text not null check (kind in ('ui', 'text')),
      source text not null,
      translation text not null,
      updated_at timestamptz not null default now()
    )`);
  // Keyed on md5(source), not source: a btree entry is capped at ~2.7KB, and long-phase
  // sources (acharya bios, grantha introductions) exceed it — "index row size 4056
  // exceeds btree version 4 maximum 2704 for index site_translations_pkey" (2026-12-05).
  // The old primary key is dropped only after this index exists, so a table created
  // before this change is migrated in place without ever losing uniqueness.
  await pool.query(
    "create unique index if not exists site_translations_source_key on site_translations (locale, kind, md5(source))",
  );
  await pool.query("alter table site_translations drop constraint if exists site_translations_pkey");
}

async function readDicts(langs: string[]): Promise<Map<string, SiteDict>> {
  const dicts = new Map(langs.map((l) => [l, { ui: {}, text: {} } as SiteDict]));
  const { rows } = await pool.query("select locale, kind, source, translation from site_translations where locale = any($1)", [langs]);
  for (const r of rows) dicts.get(r.locale)![r.kind as Kind][r.source] = r.translation;
  return dicts;
}

/** Upsert; re-translating a source replaces its row. */
async function writeRows(lang: string, rows: Row[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const slice = rows.slice(i, i + 500);
    await pool.query(
      `insert into site_translations (locale, kind, source, translation)
       select $1, k, s, t from unnest($2::text[], $3::text[], $4::text[]) as u(k, s, t)
       on conflict (locale, kind, md5(source)) do update set translation = excluded.translation, updated_at = now()`,
      [lang, slice.map((r) => r.kind), slice.map((r) => r.source), slice.map((r) => r.translation)],
    );
  }
}

// ─────────────────────────────────────────────────────────────── batching + parsing
/** Groups items into prompts of at most `maxChars` source characters (a longer item goes alone). */
function batches(items: string[], maxChars: number): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let size = 0;
  for (const it of items) {
    if (cur.length && size + it.length > maxChars) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(it);
    size += it.length + 8;
  }
  if (cur.length) out.push(cur);
  return out;
}

const numbered = (items: string[]) => items.map((t, i) => `[[${i + 1}]]\n${t}`).join("\n\n");

/** "[[n]]" marker lines → item n's translation. Missing or empty items are simply absent. */
function parseNumbered(answer: string, count: number): Map<number, string> {
  const out = new Map<number, string>();
  const marks = [...answer.matchAll(/^[ \t*_]*\[\[(\d+)\]\][ \t*_]*$/gm)];
  marks.forEach((m, i) => {
    const n = Number(m[1]);
    const end = i + 1 < marks.length ? marks[i + 1].index! : answer.length;
    const body = answer.slice(m.index! + m[0].length, end).trim();
    if (n >= 1 && n <= count && body && !out.has(n)) out.set(n, body);
  });
  return out;
}

// ─────────────────────────────────────────────────────────────── main
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(path.join(opts.varidhi, "client", "src", "lib", "translations.ts"))) {
    throw new Error(`${opts.varidhi} is not a Varidhi (Sacred-Script-Hub) checkout — set VARIDHI_REPO or pass --varidhi`);
  }
  await ensureTable();
  const plan: { phase: Phase; lang: string; texts: number; chars: number }[] = [];
  let failures = 0;

  console.log("[site-content] collecting sources (Strapi, acharya_profiles, Varidhi static files)…");
  const { sources, uiByLocale, staticMaps } = await collectSources(opts.varidhi);
  console.log(
    `[site-content] ui keys ${sources.ui.size} · static ${sources.text.static.size} · names ${sources.text.names.size} · hierarchy ${sources.text.hierarchy.size} · long ${sources.text.long.size}`,
  );

  const dicts = await readDicts(opts.langs);
  const hasStatic = (text: string, lang: string) => staticMaps.some((m) => m[text]?.[lang]);

  const uiKeysByEnglish = new Map<string, string[]>();
  for (const [key, en] of sources.ui) {
    const k = clean(en).replace(/\s+/g, " ");
    if (k) uiKeysByEnglish.set(k, [...(uiKeysByEnglish.get(k) ?? []), key]);
  }
  const reused = new Map<string, Row[]>();

  for (const phase of opts.phases) {
    // Item = English source text; for "ui", remember which keys each text fills.
    const keysByText = new Map<string, string[]>();
    const missing = new Map<string, Set<string>>(); // text → languages still lacking it
    for (const lang of opts.langs) {
      const d = dicts.get(lang)!;
      if (phase === "ui") {
        const own = uiByLocale[lang] ?? {};
        for (const [key, en] of sources.ui) {
          if (own[key] || d.ui[key] || !clean(en)) continue;
          if (!keysByText.has(en)) keysByText.set(en, []);
          if (!keysByText.get(en)!.includes(key)) keysByText.get(en)!.push(key);
          (missing.get(en) ?? missing.set(en, new Set()).get(en)!).add(lang);
        }
      } else {
        for (const t of sources.text[phase]) {
          if (d.text[t] || hasStatic(t, lang)) continue;
          // Same English as a hand-translated UI string → reuse that translation, no Gemini.
          const known = phase === "static" ? (uiKeysByEnglish.get(t) ?? []).map((k) => uiByLocale[lang]?.[k]).find(Boolean) : undefined;
          if (known) {
            d.text[t] = known;
            (reused.get(lang) ?? reused.set(lang, []).get(lang)!).push({ kind: "text", source: t, translation: known });
            continue;
          }
          (missing.get(t) ?? missing.set(t, new Set()).get(t)!).add(lang);
        }
      }
    }
    if (!opts.dryRun) for (const [lang, rows] of reused) await writeRows(lang, rows);
    reused.clear();
    const items = [...missing.keys()];
    const pairs = [...missing.values()].reduce((n, s) => n + s.size, 0);
    const chars = items.reduce((n, t) => n + t.length, 0);
    console.log(`[site-content] phase ${phase}: ${items.length} texts missing in ${pairs} text×language pairs (${chars} source chars)`);
    for (const lang of opts.langs) {
      const mine = items.filter((t) => missing.get(t)!.has(lang));
      if (mine.length) plan.push({ phase, lang, texts: mine.length, chars: mine.reduce((n, t) => n + t.length, 0) });
    }
    if (opts.dryRun || items.length === 0) continue;

    const groups = batches(items, opts.batchChars);
    for (const [bi, group] of groups.entries()) {
      const langs = opts.langs.filter((l) => group.some((t) => missing.get(t)!.has(l)));
      const names = langs.map((l) => LANGUAGE_NAMES[l]);
      const label = `${phase} batch ${bi + 1}/${groups.length} (${group.length} items × ${langs.length} languages)`;
      console.log(`[site-content] ${label}`);
      let rows: { language: string; text: string }[] = [];
      try {
        const res = await runHermexWithRetry(
          {
            sourceText: numbered(group),
            sourceLanguage: "English",
            targetLanguages: names,
            context: CONTEXT,
            chunkSize: opts.langsPerPrompt,
            headless: opts.headless,
            continueOnError: true,
          },
          3,
          5000,
        );
        rows = res.translations ?? res.results?.flatMap((r) => r.translations ?? []) ?? [];
      } catch (e) {
        console.error(`[site-content] ${label} failed — skipped, a rerun retries it: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
        failures++;
        continue;
      }

      for (const lang of langs) {
        const row = rows.find((r) => r.language?.toLowerCase() === LANGUAGE_NAMES[lang].toLowerCase());
        if (!row?.text) {
          console.warn(`[site-content]   ${lang}: no answer`);
          failures++;
          continue;
        }
        const parsed = parseNumbered(row.text, group.length);
        const d = dicts.get(lang)!;
        const wanted = group.filter((t) => missing.get(t)!.has(lang)).length;
        let got = 0;
        const out: Row[] = [];
        group.forEach((t, i) => {
          const tr = parsed.get(i + 1);
          if (!tr || !missing.get(t)!.has(lang)) return;
          if (phase === "ui") {
            for (const key of keysByText.get(t)!) {
              d.ui[key] = tr;
              out.push({ kind: "ui", source: key, translation: tr });
            }
          } else {
            d.text[t] = tr;
            out.push({ kind: "text", source: t, translation: tr });
          }
          got++;
        });
        if (got < wanted) {
          console.warn(`[site-content]   ${lang}: ${got}/${wanted} items parsed — a rerun retries the rest`);
          failures++;
        }
        await writeRows(lang, out);
      }
    }
  }
  await pool.end();
  if (opts.json) console.log(`@@PLAN ${JSON.stringify(plan)}`);
  if (opts.dryRun) return;
  console.log("[site-content] done → site_translations (live on Varidhi immediately).");
  if (failures) {
    console.error(`[site-content] ${failures} batch/language result(s) incomplete — rerun to retry them.`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
