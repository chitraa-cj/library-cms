/**
 * Hermex (Gemini) → translate each grantha's Sambandha Bhāṣya (the Strapi grantha field
 * `BhashyakaraIntroduction`, shown by the reader as "verse 0").
 *
 * The verse pipeline (`npm run hermex:grantha`) only walks manthras, so this grantha-level
 * text was never translated. Same two passes as verses:
 *   1. no English yet → Sanskrit original → English (written to EnglishTranslationText)
 *   2. English → every OtherTranslations language still missing
 * Each language chunk is written to Strapi as soon as Gemini answers, merged with what is
 * already there (existing rows are never dropped). Strapi itself is the checkpoint: a rerun
 * only asks for languages still missing.
 *
 * Usage:
 *   npm run hermex:sambandha                              # every grantha that has one
 *   npm run hermex:sambandha -- "Kathopanishad"           # one grantha (name substring)
 *   npm run hermex:sambandha -- --dry-run                 # list what is missing, no Gemini / writes
 *   npm run hermex:sambandha -- --langs Hindi,Kannada --headed
 *   npm run hermex:sambandha -- --doc <documentId>        # exactly one grantha (the portal queue)
 *   npm run hermex:sambandha -- --dry-run --json          # + a machine-readable "@@PLAN […]" line
 */
import "../server/env";
import { strapiRequest } from "../server/strapi";
import { hermexHeadless } from "../server/hermex/config";
import { otherTranslationLanguages } from "@shared/schema";
import {
  blocksToText,
  chunkArray,
  effectiveChunkSizeForSource,
  filledLangs,
  mergeTeekaEntry,
  queryTimeoutForSource,
  runHermexWithRetry,
  strapiWithRetry,
  stripEntryForPut,
  textToBlocks,
} from "./lib/hermex-grantha-sync";

const INTRO_POPULATE = "populate[BhashyakaraIntroduction][populate]=*";

function parseArgs(argv: string[]) {
  const val = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const valueFlags = new Set(["--langs", "--chunk-size", "--doc"]);
  const positionals = argv.filter((a, i) => !a.startsWith("--") && !valueFlags.has(argv[i - 1] ?? ""));
  const langs = val("--langs")?.split(",").map((s) => s.trim()).filter(Boolean) ?? [...otherTranslationLanguages];
  const unknown = langs.filter((l) => !(otherTranslationLanguages as readonly string[]).includes(l));
  if (unknown.length) throw new Error(`Unknown language(s): ${unknown.join(", ")} — use names like Hindi, Kannada`);
  return {
    nameFilter: positionals.join(" ").trim().toLowerCase(),
    docId: val("--doc"),
    json: argv.includes("--json"),
    langs,
    dryRun: argv.includes("--dry-run"),
    headless: argv.includes("--headed") ? false : hermexHeadless(),
    chunkSize: Number(val("--chunk-size") ?? 4),
  };
}

type Grantha = { documentId: string; GranthaName: string; BhashyakaraIntroduction: any };

async function listGranthasWithIntro(): Promise<Grantha[]> {
  const out: Grantha[] = [];
  for (let page = 1; ; page++) {
    const res = await strapiRequest(
      `/api/granthas?fields[0]=GranthaName&${INTRO_POPULATE}&pagination[page]=${page}&pagination[pageSize]=25`,
    );
    for (const g of res.data ?? []) {
      const e = g.BhashyakaraIntroduction;
      if (blocksToText(e?.SanskritTextEntry) || blocksToText(e?.EnglishTranslationText)) out.push(g);
    }
    if (page >= (res.meta?.pagination?.pageCount ?? 1)) return out;
  }
}

async function fetchIntro(docId: string, status: "draft" | "published" = "draft"): Promise<any> {
  const res = await strapiRequest(`/api/granthas/${docId}?status=${status}&fields[0]=GranthaName&${INTRO_POPULATE}`);
  return res?.data?.BhashyakaraIntroduction ?? null;
}

/** Re-read the field, merge the patch in, and PUT only this field. */
async function writeIntro(g: Grantha, patch: Record<string, any>, label: string): Promise<void> {
  await strapiWithRetry(`${g.GranthaName} ${label}`, async () => {
    const fresh = await fetchIntro(g.documentId);
    const payload = stripEntryForPut(mergeTeekaEntry(fresh, patch));
    if (!payload) throw new Error("nothing to write");
    await strapiRequest(`/api/granthas/${g.documentId}`, {
      method: "PUT",
      body: JSON.stringify({ data: { BhashyakaraIntroduction: payload } }),
    });
  });
}

async function translateGrantha(g: Grantha, opts: ReturnType<typeof parseArgs>): Promise<{ ok: number; fail: number }> {
  let ok = 0;
  let fail = 0;
  const context = `${g.GranthaName} — Sambandha Bhashyam (the Bhashyakara's introduction to the text)`;
  let english = blocksToText(g.BhashyakaraIntroduction?.EnglishTranslationText);

  // Pass 1: Sanskrit → English.
  if (!english) {
    const sanskrit = blocksToText(g.BhashyakaraIntroduction?.SanskritTextEntry);
    console.log(`  pass 1: Sanskrit → English (${sanskrit.length} chars)`);
    if (opts.dryRun) return { ok, fail };
    try {
      const res = await runHermexWithRetry(
        {
          sourceText: sanskrit,
          sourceLanguage: "Sanskrit",
          targetLanguages: ["English"],
          context: `${context} → English`,
          headless: opts.headless,
          queryTimeoutSec: queryTimeoutForSource(sanskrit.length),
        },
        3,
        5000,
      );
      english = (res.translations?.find((r) => r.language === "English") ?? res.translations?.[0])?.text?.trim() ?? "";
      if (!english) throw new Error("Gemini returned no English");
      await writeIntro(g, { EnglishTranslationText: textToBlocks(english) }, "English");
      ok++;
    } catch (e) {
      console.error(`  pass 1 FAILED — rerun retries it: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
      return { ok, fail: fail + 1 };
    }
  }

  // Pass 2: English → missing languages, one chunk at a time, each saved immediately.
  const have = filledLangs(g.BhashyakaraIntroduction);
  const missing = opts.langs.filter((l) => !have.has(l));
  console.log(`  pass 2: English (${english.length} chars) → ${missing.length} missing language(s)`);
  if (opts.dryRun || missing.length === 0) return { ok, fail };

  const saved: string[] = [];
  for (const langs of chunkArray(missing, effectiveChunkSizeForSource(english.length, opts.chunkSize))) {
    try {
      const res = await runHermexWithRetry(
        {
          sourceText: english,
          sourceLanguage: "English",
          targetLanguages: langs,
          context,
          headless: opts.headless,
          queryTimeoutSec: queryTimeoutForSource(english.length),
          continueOnError: true,
        },
        3,
        5000,
      );
      const rows = (res.translations ?? []).filter((r) => langs.includes(r.language) && r.text?.trim());
      if (rows.length === 0) throw new Error("Gemini returned none of the requested languages");
      await writeIntro(
        g,
        {
          OtherTranslations: rows.map((r) => ({
            LanguageOfTranslation: r.language,
            TranslationText: textToBlocks(r.text.trim()),
            isAiTranslated: true,
          })),
        },
        rows.map((r) => r.language).join(", "),
      );
      console.log(`    saved ${rows.map((r) => r.language).join(", ")}`);
      saved.push(...rows.map((r) => r.language));
      ok += rows.length;
      fail += langs.length - rows.length;
    } catch (e) {
      fail += langs.length;
      console.error(`    ${langs.join(", ")} FAILED — rerun retries them: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
    }
  }

  // The reader serves the published version; say so if the writes did not reach it.
  const published = await fetchIntro(g.documentId, "published").catch(() => null);
  const live = filledLangs(published);
  const notLive = saved.filter((l) => !live.has(l));
  if (notLive.length > 0) {
    console.warn(`  ⚠ ${notLive.length} new language(s) are not in the PUBLISHED version yet — publish "${g.GranthaName}" from the portal.`);
  }
  return { ok, fail };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const all = await listGranthasWithIntro();
  const granthas = all.filter(
    (g) => (!opts.docId || g.documentId === opts.docId) && (!opts.nameFilter || g.GranthaName.toLowerCase().includes(opts.nameFilter)),
  );
  console.log(`[sambandha] ${all.length} grantha(s) have a Sambandha Bhashyam; ${granthas.length} selected.`);
  if (opts.json) {
    const plan = granthas
      .map((g) => {
        const e = g.BhashyakaraIntroduction;
        const english = blocksToText(e?.EnglishTranslationText);
        const have = filledLangs(e);
        return {
          docId: g.documentId,
          name: g.GranthaName,
          needsEnglish: !english,
          missing: opts.langs.filter((l) => !have.has(l)),
          chars: (english || blocksToText(e?.SanskritTextEntry)).length,
        };
      })
      .filter((p) => p.needsEnglish || p.missing.length > 0);
    console.log(`@@PLAN ${JSON.stringify(plan)}`);
  }
  if (granthas.length === 0) process.exit(opts.nameFilter || opts.docId ? 1 : 0);

  let ok = 0;
  let fail = 0;
  for (const [i, g] of granthas.entries()) {
    console.log(`[sambandha] ${i + 1}/${granthas.length} ${g.GranthaName}`);
    try {
      const r = await translateGrantha(g, opts);
      ok += r.ok;
      fail += r.fail;
    } catch (e) {
      fail++;
      console.error(`  FAILED: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
    }
  }
  console.log(`[sambandha] done — ${ok} saved, ${fail} failed${fail ? " (rerun to retry)" : ""}.`);
  if (fail) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
