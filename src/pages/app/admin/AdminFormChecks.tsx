import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Clock,
  CheckCircle2,
  MessageCircle,
  Video,
  ChevronDown,
  ChevronUp,
  Check,
  Archive,
  X,
  Inbox as InboxIcon,
  Loader2,
  Pencil,
  ExternalLink,
} from "lucide-react";
import {
  sbGet,
  sbGetAll,
  sbPatch,
  sbPost,
  sbSignUrl,
} from "@/integrations/supabase/api";
import { sendPush } from "@/integrations/supabase/notify";
import { notificationCopy } from "@/lib/notification-copy";
import { stripSection } from "@/components/ProgramItemCard";
import LazyVideo from "@/components/LazyVideo";
import ExerciseSearchPopover, {
  ExerciseSearchSelection,
} from "@/components/ExerciseSearchPopover";
import {
  blockStatsLabel,
  groupSetsLabel,
  groupTypeLabel,
} from "@/lib/programSections";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import ExerciseComments from "@/components/ExerciseComments";
import BackToDashboard from "@/components/BackToDashboard";

// URL signing goes through the shared helper so an expired access
// token gets refreshed + retried instead of silently failing (which
// used to leave the coach staring at unplayable videos).
// 6h expiry: the URLs are signed once when the page loads, and the
// coach often works through the inbox over a long session. With the
// old 30 min expiry, clicking play later hit a dead URL with no
// visible error, just a player that never starts.
const signUrl = (path: string) => sbSignUrl("form-checks", path, 6 * 3600);

type FormCheck = {
  id: string;
  item_id: string | null;
  client_id: string;
  video_url: string | null;
  client_note: string | null;
  coach_feedback: string | null;
  status: "pending" | "reviewed";
  created_at: string;
  reviewed_at: string | null;
  archived_as_progress: boolean;
  archived_note: string | null;
  archived_at: string | null;
  profiles?: { first_name: string | null; last_name: string | null } | null;
  /** The prescription this video is supposed to show. Without it the
   *  coach can name the exercise but not tell, at a glance, whether the
   *  client did what was asked. */
  program_items?: {
    custom_name: string | null;
    sets: number | null;
    reps: string | null;
    notes: string | null;
    group_name: string | null;
    /** Where the exercise sits, for the "Open session" link: a remark
     *  like "I'm doing it with 40kg" needs the rest of the session to
     *  make sense. */
    week_id: string;
    program_weeks?: {
      week_number: number;
      programs?: { slug: string } | null;
    } | null;
  } | null;
};

/** One exercise of a session, as read to rebuild its group. */
type GroupMember = {
  id: string;
  week_id: string;
  order_index: number;
  custom_name: string | null;
  sets: number | null;
  reps: string | null;
  notes: string | null;
  group_name: string | null;
  rest_seconds: number | null;
};

/** A superset, drop set or circuit: the exercises in order. */
type ItemGroup = { name: string; members: GroupMember[] };

const sectionOf = (name: string | null) =>
  name?.match(/^\[([^\]]+)\]/)?.[1].trim().toUpperCase() ?? "";

/** Groups are runs of consecutive exercises sharing a group_name in the
 *  same section, exactly as the session screen draws them: the name alone
 *  is not enough, a warm-up "Superset 1" and a workout "Superset 1" often
 *  live in the same session. Single-exercise runs are left out. */
function buildGroups(items: GroupMember[]): Record<string, ItemGroup> {
  const out: Record<string, ItemGroup> = {};
  let run: GroupMember[] = [];
  const flush = () => {
    if (run.length > 1) {
      const group = { name: run[0].group_name!, members: run };
      for (const m of run) out[m.id] = group;
    }
    run = [];
  };
  for (const it of items) {
    const prev = run[run.length - 1];
    if (
      it.group_name &&
      prev &&
      prev.week_id === it.week_id &&
      prev.group_name === it.group_name &&
      sectionOf(prev.custom_name) === sectionOf(it.custom_name)
    ) {
      run.push(it);
    } else {
      flush();
      if (it.group_name) run = [it];
    }
  }
  flush();
  return out;
}

/** Embedded with every form check and comment: the prescription, plus the
 *  session it belongs to. */
const ITEM_FIELDS =
  "program_items(custom_name,sets,reps,notes,group_name,week_id,program_weeks(week_number,programs(slug)))";

/** The conversation an exercise belongs to: the block and the exercise
 *  name without its [SECTION] prefix, case and spaces ignored. The same
 *  exercise in two sessions of a block shares one thread (migration 039,
 *  where the database builds the same key). Falls back to the row itself
 *  when the block is unknown. */
const exerciseThreadKey = (
  pi: FormCheck["program_items"] | undefined | null,
  itemId: string | null
) => {
  const slug = pi?.program_weeks?.programs?.slug;
  const name = (pi?.custom_name ?? "")
    .replace(/^\[[^\]]+\]\s*/, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
  return slug && name ? `${slug}|${name}` : itemId ?? "";
};

type CommentRow = {
  id: string;
  item_id: string;
  author_id: string | null;
  author_role: "coach" | "client";
  created_at: string;
  body: string;
  dismissed_at: string | null;
  profiles?: { first_name: string | null; last_name: string | null } | null;
  program_items?: FormCheck["program_items"];
};

type Thread = {
  item_id: string;
  /** See exerciseThreadKey: one card per exercise per block. */
  key: string;
  exerciseName: string;
  /** What was prescribed on the exercise, shown above the conversation
   *  as on a form check: a question like "what is the difference" only
   *  makes sense next to the sets, reps and cues it is about. */
  item: FormCheck["program_items"];
  clientId: string | null;
  clientName: string;
  lastBody: string;
  lastAt: string;
  count: number;
  needsReply: boolean;
  /** id of the latest client comment — the row the Skip button stamps
   *  with dismissed_at to clear the thread from the inbox. */
  lastClientCommentId: string | null;
};

type PendingItem =
  | { kind: "form_check"; date: string; check: FormCheck }
  | { kind: "thread"; date: string; thread: Thread };

type ClientSection = {
  clientId: string;
  clientName: string;
  items: PendingItem[]; // oldest first
  oldestDate: string; // for section sort
  totalCount: number;
};

const formatRelativeShort = (iso: string, now: number) => {
  const diff = now - new Date(iso).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
};

const waitingTone = (iso: string, now: number): "red" | "amber" | "grey" => {
  const days = (now - new Date(iso).getTime()) / 86_400_000;
  if (days >= 3) return "red";
  if (days >= 1) return "amber";
  return "grey";
};

const waitingBadgeClass: Record<"red" | "amber" | "grey", string> = {
  red: "bg-red-100 dark:bg-red-500/15 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-500/30",
  amber: "bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-500/30",
  grey: "bg-muted text-muted-foreground border border-border",
};

const AdminFormChecks = () => {
  const [checks, setChecks] = useState<FormCheck[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  /** Group (superset, drop set, circuit) of each pending item, by item id. */
  const [groups, setGroups] = useState<Record<string, ItemGroup>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [signedUrls, setSignedUrls] = useState<Record<string, string>>({});
  const [showArchived, setShowArchived] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  /** `silent` skips the global loading spinner so a background
   *  refetch (e.g. after the coach posts a reply) doesn't flash the
   *  whole page back to "Loading…". The first call from useEffect
   *  needs the spinner; everything triggered by user action doesn't. */
  const load = async ({ silent = false }: { silent?: boolean } = {}) => {
    if (!silent) setLoading(true);
    try {
      const [rows, allComments] = await Promise.all([
        // Paged: every submission ever sent, across every client, and the
        // server stops at 1000 without saying so. 669 in October 2026 and
        // growing 150 to 250 a month, so a single read would have started
        // dropping the oldest, pending ones included, within weeks.
        sbGetAll<FormCheck>(
          `form_check_submissions?select=*,profiles(first_name,last_name),${ITEM_FIELDS}&order=created_at.desc`
        ),
        // Every comment, paged. A cap of the latest 200 (about five weeks
        // in October 2026, 778 in total) hid any thread whose last
        // exchange was older: a client answering there never surfaced.
        sbGetAll<CommentRow>(
          `exercise_comments?select=*,profiles(first_name,last_name),${ITEM_FIELDS}&order=created_at.desc`
        ),
      ]);
      setChecks(rows);

      // One thread per exercise per block: the same exercise in two
      // sessions of a block shares its conversation (migration 039), so it
      // gets one card here too, not one per session. Same key as the
      // database: the block, and the name without its [SECTION] prefix,
      // case and spaces ignored. Comments arrive sorted desc, so the first
      // of a group is the most recent; its row carries the card, and a
      // reply typed there lands under the session last talked about.
      const byItem = new Map<string, CommentRow[]>();
      for (const c of allComments) {
        const key = exerciseThreadKey(c.program_items, c.item_id);
        if (!byItem.has(key)) byItem.set(key, []);
        byItem.get(key)!.push(c);
      }
      const threadsOut: Thread[] = [];
      for (const [key, cs] of byItem) {
        const last = cs[0];
        const item_id = last.item_id;
        const clientMsg = cs.find((c) => c.author_role === "client");
        threadsOut.push({
          item_id,
          key,
          exerciseName: cs[0]?.program_items?.custom_name ?? "Exercise",
          item: cs[0]?.program_items ?? null,
          clientId: clientMsg?.author_id ?? null,
          clientName: clientMsg?.profiles?.first_name ?? "Client",
          lastBody: last.body,
          lastAt: last.created_at,
          count: cs.length,
          // A thread needs attention when the latest message is from
          // the client AND the coach hasn't dismissed it. Dismissing
          // stamps dismissed_at on that latest comment; a newer client
          // message arrives without the flag and resurfaces the thread.
          needsReply: last.author_role === "client" && !last.dismissed_at,
          lastClientCommentId:
            last.author_role === "client" ? last.id : null,
        });
      }
      threadsOut.sort(
        (a, b) => new Date(b.lastAt).getTime() - new Date(a.lastAt).getTime()
      );
      setThreads(threadsOut);

      // The rest of the superset / drop set / circuit each pending item
      // sits in. Only the sessions that hold one are read.
      const groupWeeks = [
        ...new Set(
          [
            ...rows
              .filter((r) => r.status === "pending" && r.program_items?.group_name)
              .map((r) => r.program_items!.week_id),
            ...threadsOut
              .filter((t) => t.needsReply && t.item?.group_name)
              .map((t) => t.item!.week_id),
          ].filter(Boolean)
        ),
      ];
      if (groupWeeks.length > 0) {
        const weekItems = await sbGetAll<GroupMember>(
          `program_items?select=id,week_id,order_index,custom_name,sets,reps,notes,group_name,rest_seconds&week_id=in.(${groupWeeks.join(",")})&order=week_id.asc,order_index.asc,id.asc`
        );
        setGroups(buildGroups(weekItems));
      } else {
        setGroups({});
      }

      // Sign every video URL in parallel — sequential awaits used to
      // multiply ~250 ms by the number of pending videos and made the
      // first paint of the Inbox visibly slow.
      const withVideos = rows.filter((r) => r.video_url);
      const signed = await Promise.all(
        withVideos.map(async (r) => [r.id, await signUrl(r.video_url!)] as const)
      );
      const sigs: Record<string, string> = {};
      for (const [id, url] of signed) {
        if (url) sigs[id] = url;
      }
      setSignedUrls(sigs);
    } catch (e) {
      setError(String(e));
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const reloadSilently = () => load({ silent: true });

  /** The card to bring into view once the list has been rebuilt.
   *
   *  Clearing an item removes its card, so everything below it slides up
   *  by the height of a video card while the browser keeps the scroll
   *  offset where it was — the coach ends up mid-way down some other
   *  client's section, or pinned to the bottom when the page got shorter
   *  than the current scroll. Rather than try to hold the position of
   *  something that no longer exists, we move deliberately to the next
   *  item, which is where the coach was going anyway. */
  const nextFocusRef = useRef<{
    domId: string;
    clientId: string | null;
  } | null>(null);

  useEffect(() => {
    load();
  }, []);

  // Build per-client sections from pending form checks + unanswered
  // threads. Sections sort by age of oldest item; items within each
  // section sort oldest first too — coach works top-down.
  // Comment threads on items that already have a pending form check
  // are folded into the form check entry so the coach doesn't see
  // the same exercise twice — replying inside the form check card
  // covers both.
  const sections: ClientSection[] = useMemo(() => {
    const map = new Map<string, ClientSection>();
    const itemsWithPendingCheck = new Set<string>();
    for (const c of checks) {
      if (c.status !== "pending") continue;
      const id = c.client_id;
      const name = c.profiles?.first_name ?? "Client";
      if (!map.has(id)) {
        map.set(id, {
          clientId: id,
          clientName: name,
          items: [],
          oldestDate: c.created_at,
          totalCount: 0,
        });
      }
      const sec = map.get(id)!;
      sec.items.push({ kind: "form_check", date: c.created_at, check: c });
      sec.totalCount++;
      if (c.created_at < sec.oldestDate) sec.oldestDate = c.created_at;
      if (c.item_id) itemsWithPendingCheck.add(exerciseThreadKey(c.program_items, c.item_id));
    }
    for (const t of threads) {
      if (!t.needsReply) continue;
      if (!t.clientId) continue;
      if (itemsWithPendingCheck.has(t.key)) continue;
      if (!map.has(t.clientId)) {
        map.set(t.clientId, {
          clientId: t.clientId,
          clientName: t.clientName,
          items: [],
          oldestDate: t.lastAt,
          totalCount: 0,
        });
      }
      const sec = map.get(t.clientId)!;
      sec.items.push({ kind: "thread", date: t.lastAt, thread: t });
      sec.totalCount++;
      if (t.lastAt < sec.oldestDate) sec.oldestDate = t.lastAt;
    }
    const out = Array.from(map.values());
    for (const s of out) {
      s.items.sort((a, b) => a.date.localeCompare(b.date));
    }
    out.sort((a, b) => a.oldestDate.localeCompare(b.oldestDate));
    return out;
  }, [checks, threads]);

  /** Every card in the order they appear, so "the next one" means the
   *  next one the coach can actually see — including the jump into the
   *  following client's section when the current one empties out. */
  const flatIds = useMemo(
    () =>
      sections.flatMap((s) =>
        s.items.map((it) =>
          it.kind === "form_check"
            ? `fc-${it.check.id}`
            : `th-${it.thread.item_id}`
        )
      ),
    [sections]
  );

  /** Which client each card belongs to. The next card can sit in a
   *  section the coach has collapsed, and a collapsed section renders
   *  no cards at all, so we need to know which one to open before
   *  trying to scroll to it. */
  const clientOfCard = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of sections) {
      for (const it of s.items) {
        m.set(
          it.kind === "form_check"
            ? `fc-${it.check.id}`
            : `th-${it.thread.item_id}`,
          s.clientId
        );
      }
    }
    return m;
  }, [sections]);

  /** Called by a card once it has cleared itself. Remembers what came
   *  after it, then refetches. Falls back to the previous card when the
   *  cleared one was last, so the coach lands on something rather than
   *  on the empty space where the list used to end. */
  const handleCleared = (domId: string) => {
    const i = flatIds.indexOf(domId);
    const nextId = (i >= 0 ? flatIds[i + 1] ?? flatIds[i - 1] : null) ?? null;
    nextFocusRef.current = nextId
      ? { domId: nextId, clientId: clientOfCard.get(nextId) ?? null }
      : null;
    reloadSilently();
  };

  // Runs after the rebuilt list has been laid out, so the target card is
  // already at its final position and scrolling to it lands true.
  //
  // The scroll is deliberately instant. Smooth scrolling animates over
  // several frames, and the list is still settling underneath it as the
  // signed video URLs arrive and swap players in, which cancels or
  // misplaces the animation. Instant lands once and stays.
  useLayoutEffect(() => {
    const target = nextFocusRef.current;
    if (!target) return;

    // The card we were aiming for is gone too (the coach cleared several
    // in a row, or a refetch dropped it). Stop chasing it.
    if (!flatIds.includes(target.domId)) {
      nextFocusRef.current = null;
      return;
    }

    // A collapsed section renders none of its cards, so open it first
    // and let the next commit do the scrolling. The ref is kept on
    // purpose: this effect re-runs when `collapsed` changes.
    if (target.clientId && collapsed.has(target.clientId)) {
      const clientId = target.clientId;
      setCollapsed((prev) => {
        const next = new Set(prev);
        next.delete(clientId);
        return next;
      });
      return;
    }

    const el = document.getElementById(target.domId);
    if (!el) return; // not mounted yet, keep the ref and retry next commit
    nextFocusRef.current = null;
    el.scrollIntoView({ block: "start" });
  }, [sections, collapsed, flatIds]);

  // The URL hash can deep-link to a specific client section (e.g.
  // #client-uuid). Auto-expand that section and scroll to it once
  // sections render. Without a hash we open every section by default
  // so the inbox shows everything at first paint.
  // Applied ONCE, on arrival. It used to re-run on every `sections`
  // change, and `sections` changes after every single reply: each time
  // the coach sent feedback the deep link fired again, re-collapsed
  // every other client and threw them back to the section header
  // instead of the next card. Arriving from the dashboard (which links
  // with #client-<id>) made the inbox unusable, while arriving from the
  // rail with no hash worked fine, which is why it looked intermittent.
  const hashAppliedRef = useRef(false);
  useLayoutEffect(() => {
    if (loading || hashAppliedRef.current || sections.length === 0) return;
    const hash = window.location.hash.replace("#", "");
    if (!hash) {
      hashAppliedRef.current = true;
      return;
    }
    hashAppliedRef.current = true;
    if (hash.startsWith("client-")) {
      const target = hash.slice("client-".length);
      // Collapse all except the target.
      const next = new Set<string>();
      for (const s of sections) {
        if (s.clientId !== target) next.add(s.clientId);
      }
      setCollapsed(next);
    }
    // The section wrapper is always rendered, collapsed or not, so this
    // finds it whether or not the body is open.
    const el = document.getElementById(hash);
    if (el) el.scrollIntoView({ block: "start" });
  }, [loading, sections]);

  const toggleSection = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (loading) return <div className="text-muted-foreground">Loading…</div>;
  if (error)
    return (
      <div className="bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 rounded-lg p-4 text-sm text-red-700 dark:text-red-300">
        {error}
      </div>
    );

  const reviewedChecks = checks.filter((c) => c.status === "reviewed");
  const answeredThreads = threads.filter((t) => !t.needsReply);
  const totalPending = sections.reduce((sum, s) => sum + s.totalCount, 0);
  const now = Date.now();

  return (
    <div className="space-y-6 max-w-3xl">
      <BackToDashboard />
      <div>
        <h1 className="font-heading text-3xl md:text-4xl font-bold flex items-center gap-2">
          <InboxIcon size={26} /> Inbox
        </h1>
        <p className="text-muted-foreground text-sm">
          Form checks and comments waiting for you, grouped by client.
          Oldest at the top.
        </p>
      </div>

      {sections.length === 0 ? (
        <div className="bg-surface border border-border rounded-2xl p-8 text-center space-y-2">
          <CheckCircle2 className="mx-auto text-green-600 dark:text-green-400" size={28} />
          <h2 className="font-heading text-xl font-bold">All caught up</h2>
          <p className="text-sm text-muted-foreground">
            No pending form checks or unanswered messages. Nice work.
          </p>
        </div>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            {totalPending} item{totalPending !== 1 ? "s" : ""} across{" "}
            {sections.length} client{sections.length !== 1 ? "s" : ""}
          </p>

          <div className="space-y-3">
            {sections.map((s) => {
              const isCollapsed = collapsed.has(s.clientId);
              const tone = waitingTone(s.oldestDate, now);
              return (
                <section
                  key={s.clientId}
                  id={`client-${s.clientId}`}
                  className="bg-surface border border-border rounded-2xl overflow-hidden scroll-mt-4"
                >
                  <button
                    type="button"
                    onClick={() => toggleSection(s.clientId)}
                    className="w-full text-left p-4 flex items-center gap-3 hover:bg-muted/30 transition-colors"
                  >
                    <div className="w-10 h-10 rounded-full bg-muted text-muted-foreground flex items-center justify-center font-bold shrink-0">
                      {(s.clientName || "?").charAt(0).toUpperCase()}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="font-heading font-bold text-base">
                          {s.clientName}
                        </p>
                        <span
                          className={`text-[10px] font-bold uppercase tracking-widest px-2 py-0.5 rounded ${waitingBadgeClass[tone]}`}
                        >
                          {formatRelativeShort(s.oldestDate, now)} waiting
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {s.totalCount} item{s.totalCount !== 1 ? "s" : ""}{" "}
                        pending
                      </p>
                    </div>
                    {isCollapsed ? (
                      <ChevronDown
                        size={18}
                        className="text-muted-foreground shrink-0"
                      />
                    ) : (
                      <ChevronUp
                        size={18}
                        className="text-muted-foreground shrink-0"
                      />
                    )}
                  </button>

                  {!isCollapsed && (
                    <div className="border-t border-border p-4 space-y-3 bg-muted/20">
                      {s.items.map((it) =>
                        it.kind === "form_check" ? (
                          <CheckCard
                            key={`fc-${it.check.id}`}
                            domId={`fc-${it.check.id}`}
                            check={it.check}
                            group={
                              it.check.item_id
                                ? groups[it.check.item_id]
                                : undefined
                            }
                            videoSrc={signedUrls[it.check.id]}
                            onUpdated={() =>
                              handleCleared(`fc-${it.check.id}`)
                            }
                          />
                        ) : (
                          <ThreadCard
                            key={`th-${it.thread.item_id}`}
                            domId={`th-${it.thread.item_id}`}
                            thread={it.thread}
                            group={groups[it.thread.item_id]}
                            onReplied={() =>
                              handleCleared(`th-${it.thread.item_id}`)
                            }
                          />
                        )
                      )}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}

      {/* === ARCHIVED === */}
      {(reviewedChecks.length > 0 || answeredThreads.length > 0) && (
        <section className="space-y-3">
          <button
            onClick={() => setShowArchived(!showArchived)}
            className="inline-flex items-center gap-2 hover:text-accent"
          >
            <CheckCircle2 size={20} className="text-muted-foreground" />
            <h2 className="font-heading text-2xl font-bold">
              Archived ({reviewedChecks.length + answeredThreads.length})
            </h2>
            {showArchived ? (
              <ChevronUp size={16} className="text-muted-foreground" />
            ) : (
              <ChevronDown size={16} className="text-muted-foreground" />
            )}
          </button>
          {showArchived && (
            <div className="space-y-6">
              {answeredThreads.length > 0 && (
                <div>
                  <p className="text-xs uppercase tracking-wider text-muted-foreground font-semibold mb-2">
                    Answered comments
                  </p>
                  <div className="space-y-3">
                    {answeredThreads.map((t) => (
                      <ThreadCard key={t.item_id} thread={t} compact />
                    ))}
                  </div>
                </div>
              )}
              {reviewedChecks.length > 0 && (
                <div>
                  <p className="text-xs uppercase tracking-wider text-muted-foreground font-semibold mb-2">
                    Reviewed form checks
                  </p>
                  <div className="space-y-3">
                    {reviewedChecks.map((c) => (
                      <CheckCard
                        key={c.id}
                        check={c}
                        videoSrc={signedUrls[c.id]}
                        onUpdated={load}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
};

const ThreadCard = ({
  thread,
  group,
  compact = false,
  onReplied,
  domId,
}: {
  thread: Thread;
  group?: ItemGroup;
  compact?: boolean;
  onReplied?: () => void;
  /** Anchor the inbox scrolls to when the card above this one is
   *  cleared. Absent in the compact list, which is not triaged. */
  domId?: string;
}) => {
  const [open, setOpen] = useState(!compact);
  const [skipping, setSkipping] = useState(false);

  // "Nothing to reply here" — stamp dismissed_at on the latest client
  // comment so the thread drops out of the inbox without a reply. A
  // newer client message won't carry the flag and resurfaces it.
  const skipThread = async () => {
    if (!thread.lastClientCommentId) return;
    setSkipping(true);
    try {
      await sbPatch(
        `exercise_comments?id=eq.${thread.lastClientCommentId}`,
        { dismissed_at: new Date().toISOString() }
      );
      onReplied?.();
    } finally {
      setSkipping(false);
    }
  };

  return (
    <div
      id={domId}
      className={`bg-surface border rounded-xl p-4 scroll-mt-4 ${
        thread.needsReply ? "border-accent/30" : "border-border"
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="w-full text-left"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 text-sm flex-wrap">
              <MessageCircle
                size={14}
                className="text-muted-foreground shrink-0"
              />
              <span className="font-semibold">{thread.exerciseName}</span>
            </div>
            {/* A block flex row with the text in its own truncated span.
                As an inline-flex paragraph it took the width of the whole
                comment, so a long one ran past the card's edge and under
                the date and count on the right. */}
            <p className="text-sm text-muted-foreground mt-1 flex items-center gap-1.5 min-w-0">
              {thread.needsReply ? (
                <MessageCircle size={12} className="shrink-0 text-accent" />
              ) : (
                <Check size={12} className="shrink-0 text-green-600 dark:text-green-400" />
              )}
              <span className="truncate">"{thread.lastBody}"</span>
            </p>
          </div>
          <div className="text-right shrink-0">
            <div className="text-[11px] text-muted-foreground">
              {new Date(thread.lastAt).toLocaleDateString("en-US", {
                month: "short",
                day: "numeric",
              })}
            </div>
            <div className="inline-flex items-center gap-1 mt-1 text-xs font-semibold bg-accent/10 text-accent px-2 py-0.5 rounded-full">
              <MessageCircle size={11} /> {thread.count}
            </div>
          </div>
        </div>
      </button>
      {open && (
        <div className="mt-3 pt-3 border-t border-border">
          {thread.item && (
            <Prescription itemId={thread.item_id} item={thread.item} group={group} />
          )}
          <ExerciseComments
            itemId={thread.item_id}
            clientId={thread.clientId}
            onReplied={onReplied}
            // Archived threads only: the card is opened on purpose to
            // read the exchange again. The pending cards stay as they
            // are, since opening a thread marks it read.
            defaultOpen={compact}
          />
          {thread.needsReply && thread.lastClientCommentId && (
            <div className="mt-2 flex justify-end">
              <button
                type="button"
                onClick={skipThread}
                disabled={skipping}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground border border-border rounded-full px-3 py-1.5 hover:bg-muted/40 disabled:opacity-50"
                title="Clear this thread from the inbox without replying"
              >
                {skipping ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Check size={12} />
                )}
                {skipping ? "Skipping…" : "Skip — nothing to reply"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/** Notes are stored as "Tempo: … | Load: … | free text". Split out the
 *  tempo and the load so each gets its own field, and keep the free text
 *  exactly as written: the block editor joins it with " · ", which would
 *  rewrite a note the coach never touched. Same matching as the client
 *  screen (parseNotes in ProgramItemCard), so both read the same values. */
const splitNotes = (notes: string | null) => {
  let tempo = "";
  let load = "";
  const others: string[] = [];
  for (const p of (notes ?? "").split("|").map((s) => s.trim())) {
    const t = p.match(/^Tempo:\s*(.+)$/i);
    const l = p.match(/^Load:\s*(.+)$/i);
    if (t) tempo = t[1];
    else if (l) load = l[1];
    else if (p) others.push(p);
  }
  return { tempo, load, comment: others.join(" | ") };
};

const joinNotes = (tempo: string, load: string, comment: string) =>
  [tempo && `Tempo: ${tempo}`, load && `Load: ${load}`, comment]
    .filter(Boolean)
    .join(" | ") || null;

/** The prescription for the exercise a form check answers: sets, reps,
 *  tempo and load on one line, then the coach's note on the exercise. */
/** One line of a member of a group: reps, tempo and load. The set count
 *  belongs to the whole group, so it is shown once, in the group header. */
const memberLine = (m: { reps: string | null; notes: string | null }) => {
  const n = splitNotes(m.notes);
  return [m.reps, n.tempo && `Tempo ${n.tempo}`, n.load].filter(Boolean).join("  ·  ");
};

const Prescription = ({
  itemId,
  item,
  group,
}: {
  itemId: string;
  item: NonNullable<FormCheck["program_items"]>;
  /** Set when the exercise is part of a superset, drop set or circuit:
   *  the client's remark is about the whole chain, not one line of it. */
  group?: ItemGroup;
}) => {
  // The row is edited in place rather than refetched through the page:
  // reloading the inbox to see one number change would rebuild every
  // card and lose the coach's scroll position mid-review.
  const [current, setCurrent] = useState(item);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({
    sets: item.sets,
    reps: item.reps ?? "",
    ...splitNotes(item.notes),
    // The library exercise picked to replace this one; null keeps it.
    exercise: null as ExerciseSearchSelection | null,
  });
  // After a swap: the sessions of the block where the exercise changed.
  const [swappedIn, setSwappedIn] = useState<number[]>([]);

  const shown = splitNotes(current.notes);
  const parts: string[] = [];
  if (current.sets != null && current.reps)
    parts.push(`${current.sets} × ${current.reps}`);
  else if (current.reps) parts.push(current.reps);
  else if (current.sets != null)
    parts.push(groupSetsLabel(current.group_name, current.sets));
  if (shown.tempo) parts.push(`Tempo ${shown.tempo}`);
  if (shown.load) parts.push(shown.load);

  const open = () => {
    setDraft({
      sets: current.sets,
      reps: current.reps ?? "",
      ...splitNotes(current.notes),
      exercise: null,
    });
    setError(null);
    setEditing(true);
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const tempo = draft.tempo.trim();
      const load = draft.load.trim();
      const comment = draft.comment.trim();
      // Only rewrite the notes when one of their three parts changed.
      const notesChanged =
        tempo !== shown.tempo || load !== shown.load || comment !== shown.comment;
      const patch = {
        sets: draft.sets,
        reps: draft.reps.trim() ? draft.reps.trim() : null,
        ...(notesChanged ? { notes: joinNotes(tempo, load, comment) } : {}),
      };
      // A swap first finds the same exercise in the other sessions of the
      // block, while the rows still carry the old name: an exercise too
      // hard in session 1 is too hard in session 3, and renaming only one
      // would also split the conversation the rows share (migration 039).
      let swap: { custom_name: string; sessions: number[] } | null = null;
      if (draft.exercise) {
        const ex = draft.exercise;
        const thread = await sbPost<{ id: string; week_number: number }[]>(
          "rpc/thread_item_ids",
          { p_item_id: itemId }
        ).catch(() => []);
        const ids = [...new Set([itemId, ...thread.map((t) => t.id)])];
        const rows = await sbGet<{ id: string; custom_name: string | null }[]>(
          `program_items?id=in.(${ids.join(",")})&select=id,custom_name`
        );
        // Each row keeps its own section ([WARMUP], [WORKOUT]).
        const prefixOf = (n: string | null) => n?.match(/^\[[^\]]+\]\s*/)?.[0] ?? "";
        await Promise.all(
          rows.map((r) =>
            sbPatch(`program_items?id=eq.${r.id}`, {
              custom_name: `${prefixOf(r.custom_name)}${ex.name}`,
              exercise_id: ex.id,
              video_url: ex.video_url,
            })
          )
        );
        swap = {
          custom_name: `${prefixOf(current.custom_name)}${ex.name}`,
          sessions: thread.length
            ? [...new Set(thread.map((t) => t.week_number))]
            : [current.program_weeks?.week_number].filter((n): n is number => n != null),
        };
      }
      await sbPatch(`program_items?id=eq.${itemId}`, patch);
      setCurrent({ ...current, ...patch, ...(swap ? { custom_name: swap.custom_name } : {}) });
      if (swap) setSwappedIn(swap.sessions);
      setEditing(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const textField = (
    label: string,
    key: "reps" | "tempo" | "load",
    placeholder: string
  ) => (
    <label className="min-w-0">
      <span className="block text-[10px] uppercase text-muted-foreground mb-0.5">
        {label}
      </span>
      <Input
        value={draft[key]}
        onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
        placeholder={placeholder}
        className="h-8 text-sm"
      />
    </label>
  );

  if (editing) {
    return (
      <div className="border border-accent rounded-lg p-3 mb-2">
        <p className="text-[10px] font-bold uppercase text-muted-foreground mb-2">
          Prescribed
        </p>
        <div className="mb-2">
          <span className="block text-[10px] uppercase text-muted-foreground mb-0.5">
            Exercise
          </span>
          <ExerciseSearchPopover
            value={draft.exercise?.name ?? stripSection(current.custom_name)}
            placeholder="Search the library…"
            onSelect={(e) => setDraft((d) => ({ ...d, exercise: e }))}
            size="sm"
          />
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-2">
          {/* Empty means "not prescribed", not 0. */}
          <label className="min-w-0">
            <span className="block text-[10px] uppercase text-muted-foreground mb-0.5">
              Sets
            </span>
            <Input
              type="number"
              inputMode="numeric"
              value={draft.sets ?? ""}
              onChange={(e) =>
                setDraft((d) => ({
                  ...d,
                  sets: e.target.value === "" ? null : Number(e.target.value),
                }))
              }
              className="h-8 text-sm"
            />
          </label>
          {textField("Reps", "reps", "8, 30s, AMRAP…")}
          {textField("Tempo", "tempo", "3/1/1/0")}
          {textField("Load", "load", "10kg, band…")}
        </div>
        <Textarea
          value={draft.comment}
          onChange={(e) => setDraft((d) => ({ ...d, comment: e.target.value }))}
          placeholder="Cues for the client…"
          rows={3}
          className="text-xs"
        />
        {error && <p className="text-[11px] text-red-700 dark:text-red-300 mt-1">{error}</p>}
        <div className="flex gap-2 mt-2">
          <Button size="sm" onClick={save} disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setEditing(false)}
            disabled={saving}
          >
            Cancel
          </Button>
        </div>
        <p className="text-[10px] text-muted-foreground mt-2">
          {draft.exercise
            ? "The new exercise replaces this one in every session of the block where it appears. "
            : "Applies to the current block. "}
          The client sees it next time they open the app; what they already
          logged is untouched.
        </p>
      </div>
    );
  }

  // In a group, the exercise is shown inside its chain, in order, the way
  // the client sees it: "3 × 3 · BW" alone says nothing about the band
  // that follows it in a drop set. The line being discussed stands out,
  // and reads from `current` so an Adjust shows straight away.
  const members = group?.members.map((m) =>
    m.id === itemId ? { ...m, ...current } : m
  );
  const groupStats = members
    ? blockStatsLabel(
        group!.name,
        members.find((m) => m.sets != null)?.sets ?? null,
        [...members].reverse().find((m) => (m.rest_seconds ?? 0) > 0)
          ?.rest_seconds ?? null
      )
    : null;

  return (
    <div className="border border-border rounded-lg p-3 mb-2">
      <div className="flex items-center justify-between gap-3 mb-1">
        <p className="text-[10px] font-bold uppercase text-muted-foreground">
          Prescribed
          {group && (
            <>
              {"  ·  "}
              {groupTypeLabel(group.name)}
              {groupStats && <span className="font-medium normal-case">{`  ·  ${groupStats}`}</span>}
            </>
          )}
        </p>
        <div className="flex items-center gap-3 shrink-0">
          {/* A new tab, so the inbox keeps its place and its drafts. */}
          {/* The preview, as the client sees it: reading the session in
              context, not editing it (Adjust is right next to it). */}
          {item.program_weeks?.programs?.slug && (
            <a
              href={`/app/programs/${item.program_weeks.programs.slug}?week=${item.week_id}&item=${itemId}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-[11px]"
              title="Open the whole session, as the client sees it"
            >
              <ExternalLink size={11} /> Session {item.program_weeks.week_number}
            </a>
          )}
          <button
            type="button"
            onClick={open}
            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-[11px]"
            title="Adjust this exercise"
          >
            <Pencil size={11} /> Adjust
          </button>
        </div>
      </div>
      {swappedIn.length > 0 && !members && (
        <p className="text-sm font-semibold">{stripSection(current.custom_name)}</p>
      )}
      {swappedIn.length > 0 && (
        <p className="text-[11px] text-muted-foreground mb-1">
          Replaces {stripSection(item.custom_name)}
          {swappedIn.length > 1
            ? ` in Sessions ${swappedIn.slice(0, -1).join(", ")} and ${swappedIn[swappedIn.length - 1]}`
            : ""}
        </p>
      )}
      {members ? (
        <ol className="space-y-1 mt-1.5">
          {members.map((m, i) => {
            const isThis = m.id === itemId;
            return (
              <li
                key={m.id}
                className={`flex items-baseline gap-2 text-sm ${
                  isThis ? "font-semibold" : "text-muted-foreground"
                }`}
              >
                <span
                  className={`w-4 shrink-0 tabular-nums text-xs ${
                    isThis ? "text-accent" : ""
                  }`}
                >
                  {i + 1}
                </span>
                <span className="min-w-0">
                  {stripSection(m.custom_name)}
                  {memberLine(m) && (
                    <span className={isThis ? "" : "font-normal"}>
                      {"  ·  "}
                      {memberLine(m)}
                    </span>
                  )}
                </span>
              </li>
            );
          })}
        </ol>
      ) : parts.length > 0 ? (
        <p className="text-sm font-semibold">{parts.join("  ·  ")}</p>
      ) : (
        !shown.comment && (
          <p className="text-xs text-muted-foreground italic">
            Nothing prescribed yet.
          </p>
        )
      )}
      {shown.comment && (
        <p className="text-xs text-muted-foreground whitespace-pre-wrap mt-1">
          {shown.comment}
        </p>
      )}
    </div>
  );
};

const CheckCard = ({
  check,
  group,
  videoSrc,
  onUpdated,
  domId,
}: {
  check: FormCheck;
  group?: ItemGroup;
  videoSrc: string | undefined;
  onUpdated: () => void;
  /** Anchor the inbox scrolls to when the card above this one is
   *  cleared. */
  domId?: string;
}) => {
  const [saving, setSaving] = useState(false);
  // Set by the comment box below when something is typed or attached
  // but not sent. Guards the reviewed button against discarding it.
  const [hasDraft, setHasDraft] = useState(false);
  const [archiveFormOpen, setArchiveFormOpen] = useState(false);
  const [archiveNote, setArchiveNote] = useState(check.archived_note ?? "");

  /** Replying IS reviewing. The card used to offer only the button, so
   *  a coach who wrote feedback still had to mark the check by hand and
   *  the video sat at the top of the inbox as if nothing had happened.
   *  Called after a comment goes out; the button stays for the case
   *  where the form is clean and there is nothing to say. */
  const markReviewedAfterComment = async () => {
    if (check.status === "reviewed") {
      onUpdated();
      return;
    }
    try {
      await sbPatch(`form_check_submissions?id=eq.${check.id}`, {
        status: "reviewed",
        reviewed_at: new Date().toISOString(),
      });
    } catch (e) {
      // The comment was posted, which is the part that matters. Leaving
      // it pending is recoverable; hiding the failure is not.
      console.error("could not mark the form check as reviewed", e);
    }
    onUpdated();
  };

  const toggleReviewed = async () => {
    // Marking reviewed unmounts this card, and the comment box goes with
    // it. A written reply with a photo attached used to disappear
    // without a word, and there is no draft saved anywhere to recover.
    if (
      check.status !== "reviewed" &&
      hasDraft &&
      !window.confirm(
        "You have a comment written but not sent. Marking this reviewed will discard it. Continue?"
      )
    ) {
      return;
    }
    setSaving(true);
    try {
      const nextStatus = check.status === "reviewed" ? "pending" : "reviewed";
      await sbPatch(`form_check_submissions?id=eq.${check.id}`, {
        status: nextStatus,
        reviewed_at:
          nextStatus === "reviewed" ? new Date().toISOString() : null,
      });
      onUpdated();
    } catch (e) {
      console.error(e);
    } finally {
      setSaving(false);
    }
  };

  const archive = async () => {
    setSaving(true);
    try {
      const note = archiveNote.trim();
      await sbPatch(`form_check_submissions?id=eq.${check.id}`, {
        archived_as_progress: true,
        archived_note: note || null,
        archived_at: new Date().toISOString(),
      });
      // Tell the client: archiving is the coach saying "you unlocked
      // this", and it is worth nothing if they never find out. The note
      // is the skill the coach just credited them with, so it carries
      // the message; without one we fall back to the exercise name.
      const skill =
        note ||
        (check.program_items?.custom_name
          ? stripSection(check.program_items.custom_name)
          : "");
      const copy = notificationCopy.milestone(skill);
      await sbPost("notifications", {
        user_id: check.client_id,
        type: "progress_archived",
        title: copy.title,
        body: copy.body,
        link_url: "/app/archive",
      }).catch((e) => {
        // The archive itself succeeded; a failed notification must not
        // make the coach think it didn't.
        console.error("milestone notification failed", e);
      });
      void sendPush(check.client_id, copy.title, copy.body, "/app/archive");
      setArchiveFormOpen(false);
      onUpdated();
    } catch (e) {
      console.error(e);
    } finally {
      setSaving(false);
    }
  };

  const unarchive = async () => {
    setSaving(true);
    try {
      await sbPatch(`form_check_submissions?id=eq.${check.id}`, {
        archived_as_progress: false,
        archived_at: null,
      });
      onUpdated();
    } catch (e) {
      console.error(e);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      id={domId}
      className="bg-surface border border-border rounded-xl p-4 scroll-mt-4"
    >
      <div className="flex items-start justify-between gap-3 mb-2">
        <div>
          <div className="flex items-center gap-2 text-sm">
            <Video size={14} className="text-muted-foreground" />
            <span className="font-semibold">
              {check.program_items?.custom_name ?? "Exercise"}
            </span>
            <Clock size={12} className="text-muted-foreground ml-2" />
            <span className="text-xs text-muted-foreground">
              {new Date(check.created_at).toLocaleDateString("en-US")}
            </span>
          </div>
        </div>
        <span
          className={`text-xs font-semibold px-2 py-1 rounded-full ${
            check.status === "pending"
              ? "bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300"
              : "bg-green-100 dark:bg-green-500/15 text-green-700 dark:text-green-300"
          }`}
        >
          {check.status === "pending" ? "Pending" : "Reviewed"}
        </span>
      </div>

      {/* What was asked for, next to what came back. Judging a form
          check means comparing the two, and the coach was having to
          remember the prescription or open the program in another tab. */}
      {check.item_id && check.program_items && (
        <Prescription itemId={check.item_id} item={check.program_items} group={group} />
      )}

      {check.client_note && (
        <div className="bg-muted/40 border border-border rounded-lg p-3 mb-2">
          <p className="text-[10px] font-bold uppercase text-muted-foreground mb-1 inline-flex items-center gap-1">
            <MessageCircle size={10} /> Note from client
          </p>
          <p className="text-sm whitespace-pre-wrap">{check.client_note}</p>
        </div>
      )}

      {videoSrc ? (
        <>
          <LazyVideo
            src={videoSrc}
            className="w-full rounded-lg max-h-[400px]"
          />
          {/* Escape hatch for heavy clips on a weak connection: phone
              captures arrive at 10-15 Mbps, more than the wifi can
              stream, so the player stalls forever. Downloading is
              resumable and works at any speed. */}
          <a
            href={`${videoSrc}&download=`}
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground mt-1.5"
          >
            <Video size={12} /> Download video (if playback stalls)
          </a>
        </>
      ) : (
        <p className="text-xs text-muted-foreground italic">
          Video unavailable.
        </p>
      )}

      {/* The reply lives with the video it answers. Before this, feedback
          had to be written on the exercise elsewhere, which is why a
          reviewed clip kept sitting at the top of the inbox. */}
      {check.item_id && (
        <div className="mt-3 pt-3 border-t border-border">
          <ExerciseComments
            itemId={check.item_id}
            clientId={check.client_id}
            onReplied={markReviewedAfterComment}
            onDraftChange={setHasDraft}
          />
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          size="sm"
          variant={check.status === "reviewed" ? "outline" : "default"}
          onClick={toggleReviewed}
          disabled={saving}
          className="gap-2"
        >
          <CheckCircle2 size={14} />
          {saving
            ? "…"
            : check.status === "reviewed"
              ? "Mark as pending again"
              : "Mark as reviewed"}
        </Button>
        {check.archived_as_progress ? (
          <Button
            size="sm"
            variant="outline"
            onClick={unarchive}
            disabled={saving}
            className="gap-2 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10"
          >
            <Archive size={14} />
            Archived (remove)
          </Button>
        ) : (
          !archiveFormOpen && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setArchiveFormOpen(true)}
              disabled={saving}
              className="gap-2"
            >
              <Archive size={14} />
              Archive as progress
            </Button>
          )
        )}
      </div>

      {archiveFormOpen && !check.archived_as_progress && (
        <div className="mt-3 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 rounded-lg p-3 space-y-2">
          <label className="text-xs font-semibold text-amber-800 dark:text-amber-300 uppercase tracking-wide block">
            Short description (what's this progress about?)
          </label>
          <Input
            value={archiveNote}
            onChange={(e) => setArchiveNote(e.target.value)}
            placeholder="e.g. Handstand: first 5 sec freestanding hold"
            maxLength={200}
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={archive}
              disabled={saving}
              className="gap-1.5"
            >
              <Archive size={14} />
              {saving ? "Saving…" : "Archive"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setArchiveFormOpen(false);
                setArchiveNote(check.archived_note ?? "");
              }}
              disabled={saving}
              className="gap-1.5"
            >
              <X size={14} /> Cancel
            </Button>
          </div>
        </div>
      )}

      {check.archived_as_progress && check.archived_note && (
        <p className="mt-2 text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 rounded px-2 py-1">
          <Archive size={10} className="inline mr-1" />
          Archived as: <span className="font-semibold">{check.archived_note}</span>
        </p>
      )}

      {/* There used to be a second copy of the thread here, under "Use the
          comment thread below to reply". Left over from before the reply
          moved under the video, it showed the same conversation twice in
          one card (Maxime, 2026-12-02). */}
    </div>
  );
};

export default AdminFormChecks;
