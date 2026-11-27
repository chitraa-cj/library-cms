/**
 * "Translate everything missing" — the non-verse content, run through the same queue.
 *
 * Two kinds of job sit beside the per-grantha verse jobs, told apart by `inputRef`:
 *   content:site       one item per (phase, Varidhi locale)  → script/hermex-site-content-translate.ts
 *   content:sambandha  one item per grantha (documentId)      → script/hermex-sambandha-translate.ts
 *
 * Each item runs the existing CLI as a child process instead of re-implementing it. Both
 * scripts skip whatever is already translated (their output files / Strapi are the
 * checkpoint), exit non-zero when anything failed, and so a retried item resumes where the
 * last attempt stopped. The worker runs one item at a time, so the child never competes
 * with another Hermex run for the browser profile.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "../hermex/config";

export const SITE_REF = "content:site";
export const SAMBANDHA_REF = "content:sambandha";

export const SITE_PHASES = ["ui", "static", "names", "hierarchy", "long"] as const;
export type SitePhase = (typeof SITE_PHASES)[number];

export interface SitePlanRow {
  phase: SitePhase;
  lang: string;
  texts: number;
  chars: number;
}

export interface SambandhaPlanRow {
  docId: string;
  name: string;
  needsEnglish: boolean;
  missing: string[];
  chars: number;
}

const SCRIPTS = {
  site: "script/hermex-site-content-translate.ts",
  sambandha: "script/hermex-sambandha-translate.ts",
} as const;

interface ScriptResult {
  code: number | null;
  /** Last lines of combined output, for the item's error / summary. */
  tail: string[];
  plan: unknown;
}

function tsxBin(): string {
  const bin = path.join(repoRoot(), "node_modules", ".bin", "tsx");
  if (!fs.existsSync(bin)) throw new Error(`tsx is not installed (${bin}) — run npm install on this server.`);
  return bin;
}

/**
 * Run one of the CLI scripts. Aborting `signal` kills the whole process group (tsx, node
 * and the Hermex python/Chrome under it), SIGTERM first so Hermex can close its browser.
 */
export function runContentScript(
  which: keyof typeof SCRIPTS,
  args: string[],
  opts: { signal?: AbortSignal; log?: (line: string) => void } = {},
): Promise<ScriptResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(tsxBin(), [SCRIPTS[which], ...args], {
      cwd: repoRoot(),
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tail: string[] = [];
    let plan: unknown = null;
    const onData = (buf: Buffer) => {
      for (const line of buf.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        if (line.startsWith("@@PLAN ")) {
          try {
            plan = JSON.parse(line.slice(7));
          } catch {
            /* a torn line — the caller reports "no plan" */
          }
          continue;
        }
        opts.log?.(line);
        tail.push(line);
        if (tail.length > 40) tail.shift();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    const kill = () => {
      try {
        process.kill(-child.pid!, "SIGTERM");
        setTimeout(() => {
          try {
            process.kill(-child.pid!, "SIGKILL");
          } catch {
            /* already gone */
          }
        }, 10_000).unref?.();
      } catch {
        /* already gone */
      }
    };
    if (opts.signal?.aborted) kill();
    opts.signal?.addEventListener("abort", kill, { once: true });

    child.on("error", reject);
    child.on("close", (code) => {
      opts.signal?.removeEventListener("abort", kill);
      resolve({ code, tail, plan });
    });
  });
}

/** The useful part of a failed run: the error line(s), not the stack trace under them. */
function failureText(r: ScriptResult): string {
  const lines = r.tail.filter((l) => !/^\s+at /.test(l) && !/^\s*[{}]\s*$/.test(l) && !/^\s*\^\s*$/.test(l));
  const errors = lines.filter((l) => /error|failed|cannot|not /i.test(l));
  return (errors.length ? errors : lines).slice(-3).join(" | ") || `exit ${r.code}`;
}

function planOrThrow<T>(r: ScriptResult, what: string): T {
  if (r.code !== 0 || !Array.isArray(r.plan)) {
    throw new Error(`Could not work out what ${what} is missing: ${failureText(r)}`);
  }
  return r.plan as T;
}

/** Read-only: what each kind still lacks. No Gemini, no writes. */
export async function contentPlan(): Promise<{ site: SitePlanRow[]; sambandha: SambandhaPlanRow[] }> {
  const [site, sambandha] = await Promise.all([
    runContentScript("site", ["--dry-run", "--json"]),
    runContentScript("sambandha", ["--dry-run", "--json"]),
  ]);
  return {
    site: planOrThrow<SitePlanRow[]>(site, "site content"),
    sambandha: planOrThrow<SambandhaPlanRow[]>(sambandha, "the Sambandha Bhashyam"),
  };
}

/** Item payload for a site-content item (stored in `original_text`). */
export function sitePayload(row: Pick<SitePlanRow, "phase" | "lang">): string {
  return JSON.stringify({ phase: row.phase, lang: row.lang });
}

export interface ContentItemInput {
  kind: string;
  mantraDocId: string;
  mantraLabel: string;
  payload: string | null;
  signal?: AbortSignal;
}

/** One queue item of a content job. Throws (→ retry) when the script reports a failure. */
export async function translateContentItem(input: ContentItemInput): Promise<{ ok: number; failed: number; units: number; summary: string }> {
  let args: string[];
  let which: keyof typeof SCRIPTS;
  if (input.kind === SITE_REF) {
    const { phase, lang } = JSON.parse(input.payload ?? "{}");
    if (!SITE_PHASES.includes(phase) || !/^[a-z]{2,3}$/.test(lang ?? "")) throw new Error(`Bad site-content item payload: ${input.payload}`);
    which = "site";
    args = ["--phases", phase, "--langs", lang];
  } else if (input.kind === SAMBANDHA_REF) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.mantraDocId)) throw new Error(`Bad grantha documentId: ${input.mantraDocId}`);
    which = "sambandha";
    args = ["--doc", input.mantraDocId];
  } else {
    throw new Error(`Unknown content job kind ${input.kind}`);
  }

  const r = await runContentScript(which, args, { signal: input.signal });
  const summary = r.tail.slice(-8).join("\n");
  if (input.signal?.aborted) throw new Error(`${input.mantraLabel}: stopped.`);
  if (r.code !== 0) throw new Error(`${input.mantraLabel}: ${failureText(r)}`);
  return { ok: 1, failed: 0, units: 1, summary };
}
