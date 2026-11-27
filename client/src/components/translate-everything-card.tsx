/**
 * "Translate everything missing": scan what is still untranslated (site content,
 * Sambandha Bhashyam, verses), then queue all of it with one click. The scan is
 * read-only; what is already translated never reaches Gemini again.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, Play, RefreshCw, Sparkles } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";

const PLAN_URL = "/api/translation-jobs/everything/plan";
const QUEUE_URL = "/api/translation-jobs/everything";

type PlanView = {
  checked_at: string;
  site: {
    already_queued: boolean;
    items: number;
    texts: number;
    languages: number;
    by_phase: { phase: string; languages: number; texts: number }[];
  };
  sambandha: {
    already_queued: boolean;
    granthas: { name: string; missing: number; needs_english: boolean; chars: number }[];
  };
  verses: {
    granthas: number;
    already_queued: number;
    queueing: { total: number; done: number; queued: number } | null;
    last_errors: string[];
  };
};

const PHASE_LABEL: Record<string, string> = {
  ui: "UI labels",
  static: "Page text (home, landing pages, breadcrumbs, sidebar)",
  names: "Names",
  hierarchy: "Chapter / section titles",
  long: "Introductions, bios, mutt texts",
};

const n = (v: number | undefined) => (v ?? 0).toLocaleString();

export function TranslateEverythingCard({ onQueued }: { onQueued: () => void }) {
  const { toast } = useToast();
  const [checking, setChecking] = useState(false);
  const [pick, setPick] = useState({ site: true, sambandha: true, verses: false });

  const plan = useQuery<PlanView>({
    queryKey: [PLAN_URL],
    queryFn: async () => (await apiRequest("GET", `${PLAN_URL}?fresh=1`)).json(),
    enabled: checking,
    staleTime: Infinity,
    // While verses are being queued in the background, keep the counter moving.
    refetchInterval: (q) => (q.state.data?.verses.queueing ? 5000 : false),
  });

  const queue = useMutation({
    mutationFn: async () => (await apiRequest("POST", QUEUE_URL, pick)).json(),
    onSuccess: (data: { queued: string[] }) => {
      toast({
        title: data.queued.length ? "Translations queued" : "Nothing to queue",
        description: data.queued.length ? data.queued.join(" · ") : "Everything selected is already translated or queued.",
      });
      void queryClient.invalidateQueries({ queryKey: [PLAN_URL] });
      onQueued();
    },
    onError: (err: any) => toast({ variant: "destructive", title: "Could not queue", description: err?.message }),
  });

  const p = plan.data;
  const siteTodo = p && !p.site.already_queued ? p.site.items : 0;
  const sambandhaTodo = p && !p.sambandha.already_queued ? p.sambandha.granthas.length : 0;
  const versesTodo = p ? p.verses.granthas - p.verses.already_queued : 0;
  const anything = (pick.site && siteTodo > 0) || (pick.sambandha && sambandhaTodo > 0) || (pick.verses && versesTodo > 0);

  return (
    <Card data-testid="card-translate-everything">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Sparkles className="h-4 w-4 text-primary" /> Translate everything missing
        </CardTitle>
        <CardDescription>
          Checks every grantha name, chapter title, introduction, Sambandha Bhāṣya, acharya, mutt and UI label
          for languages that are still missing, then queues only those. Site content and the Sambandha Bhāṣya
          run first; verses after. Safe to press again — finished work is skipped.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {!checking ? (
          <Button onClick={() => setChecking(true)} data-testid="button-check-missing">
            <RefreshCw className="mr-2 h-4 w-4" /> Check what's missing
          </Button>
        ) : !p && (plan.isLoading || plan.isFetching) ? (
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Scanning Strapi, acharyas, mutts and the site files… (up to a minute)
          </div>
        ) : plan.isError ? (
          <div className="space-y-2">
            <p className="text-destructive">{(plan.error as Error)?.message}</p>
            <Button variant="outline" size="sm" onClick={() => plan.refetch()}>
              Try again
            </Button>
          </div>
        ) : p ? (
          <>
            <div className="space-y-3">
              <Row
                checked={pick.site}
                onChange={(v) => setPick({ ...pick, site: v })}
                disabled={siteTodo === 0}
                title="Site content"
                status={p.site.already_queued ? "already queued" : p.site.items === 0 ? "complete" : null}
              >
                {p.site.items > 0 ? (
                  <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                    {p.site.by_phase
                      .filter((ph) => ph.languages > 0)
                      .map((ph) => (
                        <li key={ph.phase}>
                          {PHASE_LABEL[ph.phase] ?? ph.phase}: {n(ph.texts)} text×language gaps across {ph.languages} languages
                        </li>
                      ))}
                  </ul>
                ) : null}
              </Row>
              <Row
                checked={pick.sambandha}
                onChange={(v) => setPick({ ...pick, sambandha: v })}
                disabled={sambandhaTodo === 0}
                title="Sambandha Bhāṣya"
                status={p.sambandha.already_queued ? "already queued" : p.sambandha.granthas.length === 0 ? "complete" : null}
              >
                {p.sambandha.granthas.length > 0 ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {p.sambandha.granthas.length} grantha(s) missing languages:{" "}
                    {p.sambandha.granthas
                      .slice(0, 6)
                      .map((g) => `${g.name} (${g.missing})`)
                      .join(", ")}
                    {p.sambandha.granthas.length > 6 ? ", …" : ""}
                  </p>
                ) : null}
              </Row>
              <Row
                checked={pick.verses}
                onChange={(v) => setPick({ ...pick, verses: v })}
                disabled={versesTodo === 0 || Boolean(p.verses.queueing)}
                title="Verses (mūla, bhāṣya, ṭīkā)"
                status={p.verses.queueing ? `queueing ${p.verses.queueing.done}/${p.verses.queueing.total}…` : null}
              >
                <p className="mt-1 text-xs text-muted-foreground">
                  A job for each of {n(versesTodo)} grantha(s) without one already running
                  {p.verses.already_queued ? ` (${p.verses.already_queued} already queued)` : ""}. Each verse is checked
                  by the worker and skipped instantly when nothing is missing — but this is weeks of Gemini time.
                </p>
                {p.verses.last_errors.length ? (
                  <p className="mt-1 text-xs text-destructive">{p.verses.last_errors.join(" · ")}</p>
                ) : null}
              </Row>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => queue.mutate()} disabled={!anything || queue.isPending} data-testid="button-queue-everything">
                {queue.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Play className="mr-2 h-4 w-4" />}
                Queue the rest
              </Button>
              <Button variant="ghost" size="sm" onClick={() => plan.refetch()} disabled={plan.isFetching}>
                {plan.isFetching ? <Loader2 className="mr-2 h-3 w-3 animate-spin" /> : <RefreshCw className="mr-2 h-3 w-3" />}
                Check again
              </Button>
              <span className="text-xs text-muted-foreground">Checked {new Date(p.checked_at).toLocaleTimeString()}</span>
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}

function Row(props: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled: boolean;
  title: string;
  status: string | null;
  children?: React.ReactNode;
}) {
  return (
    <label className="flex items-start gap-3">
      <Checkbox
        className="mt-0.5"
        checked={props.checked && !props.disabled}
        disabled={props.disabled}
        onCheckedChange={(v) => props.onChange(v === true)}
      />
      <div>
        <div className="flex items-center gap-2 font-medium">
          {props.title}
          {props.status ? <Badge variant="secondary">{props.status}</Badge> : null}
        </div>
        {props.children}
      </div>
    </label>
  );
}
