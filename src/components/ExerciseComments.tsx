import { useEffect, useRef, useState, FormEvent } from "react";
import { ImagePlus, Loader2, MessageCircle, Pencil, Send, Trash2, Wand2, X } from "lucide-react";
import {
  sbGet,
  sbPost,
  sbPatch,
  sbDelete,
  sbSignUrl,
} from "@/integrations/supabase/api";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useTouchInput } from "@/hooks/use-mobile";
import { rewriteComment, sendPush } from "@/integrations/supabase/notify";
import { notificationCopy } from "@/lib/notification-copy";

type Comment = {
  id: string;
  item_id: string;
  author_id: string | null;
  author_role: "coach" | "client";
  body: string;
  /** Storage paths in `comment-images`, not URLs: the bucket is private
   *  and every display goes through a signed link. */
  image_urls: string[] | null;
  parent_id: string | null;
  created_at: string;
  profiles?: { first_name: string | null; last_name: string | null } | null;
};

type Read = { user_id: string; item_id: string; last_read_at: string };

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
const SESSION_KEY = "ldmove-session";

function getToken(): string | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw).access_token ?? null;
  } catch {
    return null;
  }
}

/** Whose thread this is.
 *
 *  The screen that owns it usually knows and passes `clientId`. When it
 *  doesn't, the exercise itself says so: item -> week -> program ->
 *  assigned client. Both the push and the image folder need this answer,
 *  which is why it lives on its own.
 */
async function resolveThreadClient(
  itemId: string,
  clientId: string | null | undefined
): Promise<string | null> {
  if (clientId) return clientId;
  const rows = await sbGet<
    { program_weeks?: { programs?: { assigned_client_id?: string } } }[]
  >(
    `program_items?id=eq.${itemId}&select=program_weeks(programs(assigned_client_id))&limit=1`
  );
  return rows[0]?.program_weeks?.programs?.assigned_client_id ?? null;
}

/** Push the coach's feedback to the client's phone.
 *
 *  Silent-failure throughout: the comment is already posted and visible,
 *  and a phone that cannot be reached must not look like a failed reply.
 */
async function notifyClientOfComment(
  itemId: string,
  clientId: string | null | undefined
) {
  try {
    const recipient = await resolveThreadClient(itemId, clientId);
    if (!recipient) return;
    await sendPush(
      recipient,
      notificationCopy.comment.title,
      notificationCopy.comment.body,
      "/app/inbox",
      "comment"
    );
  } catch (e) {
    console.error("could not push the comment", e);
  }
}

// Upsert the current user's last_read_at for these items using ON
// CONFLICT: every row of the thread at once, since they are read together.
// Goes through sbPost so an expired token gets refreshed + retried.
async function markRead(userId: string, itemIds: string[]) {
  const now = new Date().toISOString();
  try {
    await sbPost(
      "comment_reads?on_conflict=user_id,item_id",
      itemIds.map((item_id) => ({ user_id: userId, item_id, last_read_at: now })),
      { merge: true }
    );
  } catch (e) {
    console.error("markRead", e);
  }
}

/** A row that shares this exercise's thread: the same exercise in another
 *  session of the same block (see migration 039). */
type ThreadItem = { id: string; week_number: number; week_title: string | null };

/** The rows whose comments make up one thread, asked once per item and
 *  remembered for the page: a session renders a thread per exercise. If
 *  the lookup fails, the thread falls back to its own row, as before. */
const threadItemsCache = new Map<string, Promise<ThreadItem[]>>();
function threadItemsFor(itemId: string): Promise<ThreadItem[]> {
  let p = threadItemsCache.get(itemId);
  if (!p) {
    p = sbPost<ThreadItem[]>("rpc/thread_item_ids", { p_item_id: itemId })
      .then((rows) => (rows?.length ? rows : [{ id: itemId, week_number: 0, week_title: null }]))
      .catch(() => {
        threadItemsCache.delete(itemId);
        return [{ id: itemId, week_number: 0, week_title: null }];
      });
    threadItemsCache.set(itemId, p);
  }
  return p;
}

const MAX_IMAGE_MB = 10;
/** Enough for two angles or a before/after, which is what a correction
 *  needs. More than this turns a coaching note into an album. */
const MAX_IMAGES = 4;

/** Put one image in the private `comment-images` bucket and hand back
 *  its storage path.
 *
 *  `folder` is the CLIENT of the thread, never the uploader: the bucket
 *  policy grants a client read access to their own folder, so filing the
 *  coach's picture under the coach would leave the client unable to see
 *  the very thing that was sent to them.
 */
async function uploadCommentImage(file: File, folder: string): Promise<string> {
  const ext = (file.name.split(".").pop() || "jpg").toLowerCase();
  const path = `${folder}/${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}.${ext}`;
  const token = getToken();
  if (!token) throw new Error("Not signed in");
  const res = await fetch(
    `${SUPABASE_URL}/storage/v1/object/comment-images/${path}`,
    {
      method: "POST",
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${token}`,
        "x-upsert": "false",
      },
      body: file,
    }
  );
  if (!res.ok) throw new Error(await res.text());
  return path;
}

/** The picture attached to a comment, shown inline at a size that reads
 *  on a phone. Tapping opens the full-resolution file, which is what a
 *  client does with an annotated position. */
const CommentImages = ({ srcs }: { srcs: string[] | undefined }) => {
  if (!srcs?.length) return null;
  // A single picture keeps the full width it had before. Several sit
  // side by side and wrap, so two angles of the same rep read as one
  // correction rather than a stack.
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {srcs.map((src, i) => (
        <a key={src + i} href={src} target="_blank" rel="noreferrer">
          <img
            src={src}
            alt={srcs.length > 1 ? `Attached ${i + 1}` : "Attached"}
            className={`rounded-md border border-border w-auto ${
              srcs.length > 1 ? "max-h-44" : "max-h-72"
            }`}
            loading="lazy"
          />
        </a>
      ))}
    </div>
  );
};

/**
 * Per-exercise discussion thread.
 *
 * `readOnly` flips the component into archive mode: no compose form,
 * no delete buttons, no toggle. The thread stays open so the coaching
 * history can be skimmed like a transcript. Used on archived programs
 * to keep the past consultable but immutable.
 *
 * `previewLastOnly` is the workout-page mode: thread stays collapsed,
 * but the most recent message is shown inline as a preview so the
 * client lands on the latest coach feedback they need to apply
 * without scrolling through the full history. The toggle still
 * exposes the rest of the conversation on demand.
 *
 * `onReplied` lets the parent refetch its own state after the coach
 * (or client) posts a comment — needed because a coach reply also
 * auto-marks pending form checks as reviewed, and the inbox upstream
 * has to re-read to drop the entry that no longer applies.
 */
const ExerciseComments = ({
  itemId,
  readOnly = false,
  previewLastOnly = false,
  onReplied,
  clientId,
  onDraftChange,
  defaultOpen = false,
}: {
  itemId: string;
  readOnly?: boolean;
  /** Starts with the conversation shown instead of behind "Add a
   *  comment". For a thread the coach opened on purpose to read it again
   *  (the archived answered comments): collapsed, the messages and their
   *  edit pencils were hidden behind a label that reads like an empty
   *  thread. */
  defaultOpen?: boolean;
  previewLastOnly?: boolean;
  onReplied?: () => void;
  /** Whose thread this is. Only used to pick the language the rewrite
   *  comes back in; without it the assistant defaults to English. */
  clientId?: string | null;
  /** Reports whether something is typed or attached but not sent yet.
   *  The screen around this thread can then refuse to throw the draft
   *  away without asking: the form-check card unmounts the moment it is
   *  marked reviewed, and a written comment with a photo attached died
   *  with it, silently. */
  onDraftChange?: (hasDraft: boolean) => void;
}) => {
  const { user, profile } = useAuth();
  const [open, setOpen] = useState(readOnly || defaultOpen);
  const [userToggled, setUserToggled] = useState(false);
  const [comments, setComments] = useState<Comment[]>([]);
  const [body, setBody] = useState("");
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // When this user last read each row of the thread, by item id. A
  // comment is unread when it is newer than the read mark of its own row.
  const [readAt, setReadAt] = useState<Record<string, string>>({});
  // The rows sharing this thread (this exercise in other sessions of the
  // block). A message written under another session says which one.
  const [threadItems, setThreadItems] = useState<ThreadItem[]>([]);
  const threadIds = () =>
    threadItems.length ? threadItems.map((t) => t.id) : [itemId];
  const sessionLabel = (commentItemId: string) => {
    if (commentItemId === itemId || threadItems.length < 2) return null;
    const t = threadItems.find((x) => x.id === commentItemId);
    return t ? `Session ${t.week_number}` : null;
  };
  const [rewriting, setRewriting] = useState(false);
  // Keeps the draft as typed so one click can put it back: the rewrite
  // is a suggestion, and changing your mind should not mean retyping.
  const [beforeRewrite, setBeforeRewrite] = useState<string | null>(null);
  const [rewriteError, setRewriteError] = useState<string | null>(null);
  // Attachment being composed: the file itself, plus a local object URL
  // so the sender sees what they picked before it leaves the phone.
  const [pending, setPending] = useState<{ file: File; preview: string }[]>([]);
  const [sendError, setSendError] = useState<string | null>(null);
  // Signed links for the images already in the thread, keyed by comment
  // id. The bucket is private, so nothing renders without one.
  const [signed, setSigned] = useState<Record<string, string[]>>({});
  const imageInput = useRef<HTMLInputElement>(null);
  const touchInput = useTouchInput();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // When set, focus the textarea on the next render that has it
  // mounted. We can't focus directly inside the click handler because
  // the textarea is rendered conditionally on `open`.
  const focusOnOpenRef = useRef(false);

  // Tell the surrounding screen whether there is unsent work here, so it
  // can ask before doing something that would discard it.
  useEffect(() => {
    onDraftChange?.(Boolean(body.trim() || pending.length));
  }, [body, pending, onDraftChange]);

  const load = async () => {
    setLoading(true);
    try {
      // One conversation per exercise in a block: the same exercise in
      // other sessions shares this thread (Maxime, 2026-12-03).
      const tItems = await threadItemsFor(itemId);
      const ids = tItems.map((t) => t.id).join(",");
      const [rows, reads] = await Promise.all([
        sbGet<Comment[]>(
          `exercise_comments?item_id=in.(${ids})&select=*,profiles(first_name,last_name)&order=created_at.asc`
        ),
        user
          ? sbGet<Read[]>(
              `comment_reads?user_id=eq.${user.id}&item_id=in.(${ids})&select=item_id,last_read_at`
            )
          : Promise.resolve([] as Read[]),
      ]);
      setThreadItems(tItems);
      setComments(rows);
      setReadAt(Object.fromEntries(reads.map((r) => [r.item_id, r.last_read_at])));
      setLoaded(true);

      // Sign the attachments in parallel: a thread with a handful of
      // pictures should not open one round-trip at a time.
      const withImages = rows.filter((r) => r.image_urls?.length);
      if (withImages.length) {
        const pairs = await Promise.all(
          withImages.map(
            async (r) =>
              [
                r.id,
                (
                  await Promise.all(
                    r.image_urls!.map((p) =>
                      sbSignUrl("comment-images", p)
                    )
                  )
                ).filter((u): u is string => Boolean(u)),
              ] as const
          )
        );
        setSigned((prev) => {
          const next = { ...prev };
          for (const [id, urls] of pairs) if (urls.length) next[id] = urls;
          return next;
        });
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  const pickImages = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setSendError(null);
    const accepted: { file: File; preview: string }[] = [];
    let rejected = 0;
    for (const file of Array.from(files)) {
      if (file.size > MAX_IMAGE_MB * 1024 * 1024) {
        rejected++;
        continue;
      }
      accepted.push({ file, preview: URL.createObjectURL(file) });
    }
    if (rejected > 0) {
      setSendError(
        `${rejected} image${rejected > 1 ? "s" : ""} over ${MAX_IMAGE_MB} MB left out.`
      );
    }
    // Appended, not replaced: picking a second time adds an angle
    // rather than swapping the first one out.
    setPending((prev) => [...prev, ...accepted].slice(0, MAX_IMAGES));
    // Clearing the input lets the same file be picked again after a
    // removal, which the browser otherwise treats as "no change".
    if (imageInput.current) imageInput.current.value = "";
  };

  const removePending = (index: number) => {
    setPending((prev) => {
      const gone = prev[index];
      if (gone) URL.revokeObjectURL(gone.preview);
      return prev.filter((_, i) => i !== index);
    });
    if (imageInput.current) imageInput.current.value = "";
  };

  // Always reload on open (so new messages show up) AND mark as read.
  useEffect(() => {
    if (open) {
      (async () => {
        await load();
        const ids = (await threadItemsFor(itemId)).map((t) => t.id);
        if (user) await markRead(user.id, ids);
        const now = new Date().toISOString();
        setReadAt(Object.fromEntries(ids.map((id) => [id, now])));
      })();
    } else if (!loaded) {
      // Quick pre-load to know if there are unread ones (for the red dot)
      load();
    }
  }, [open]);

  // Auto-open once we know there are existing comments, so the thread is
  // visible in a single click. The user can still collapse manually.
  // In preview mode we keep the thread collapsed and rely on the
  // preview card below to surface the latest message instead.
  useEffect(() => {
    if (previewLastOnly) return;
    if (loaded && !userToggled && comments.length > 0) {
      setOpen(true);
    }
  }, [loaded, comments.length, userToggled, previewLastOnly]);

  // Land the cursor in the compose field as soon as the user clicks
  // Reply, so they can type without an extra click.
  useEffect(() => {
    if (open && focusOnOpenRef.current && textareaRef.current) {
      textareaRef.current.focus();
      focusOnOpenRef.current = false;
    }
  }, [open]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = body.trim();
    // A picture on its own is a complete message here: "look at this
    // frame" needs no caption to be understood.
    if ((!trimmed && pending.length === 0) || !user || !profile) return;
    setSendError(null);

    // Optimistic update: the comment lands in the thread instantly.
    // The form clears, the user sees their message right away, and
    // every network call runs in the background. If the POST fails
    // we roll back and put the text back in the input so they can
    // retry without retyping.
    const attachments = pending;
    const tempId = `temp-${Date.now()}`;
    const optimistic: Comment = {
      id: tempId,
      item_id: itemId,
      author_id: user.id,
      author_role: profile.role,
      body: trimmed,
      image_urls: attachments.map(() => "pending"),
      parent_id: null,
      created_at: new Date().toISOString(),
      profiles: {
        first_name: profile.first_name,
        last_name: profile.last_name,
      },
    };
    setComments((cs) => [...cs, optimistic]);
    // The local previews stand in for the signed links until the real
    // ones come back with the reload.
    if (attachments.length) {
      setSigned((s) => ({ ...s, [tempId]: attachments.map((a) => a.preview) }));
    }
    setBody("");
    setPending([]);
    if (imageInput.current) imageInput.current.value = "";
    setSending(true);

    try {
      let imagePaths: string[] = [];
      if (attachments.length) {
        // Whoever sends them, the files are filed under the client, so
        // the client can read them back.
        const folder =
          profile.role === "coach"
            ? await resolveThreadClient(itemId, clientId)
            : user.id;
        if (!folder) throw new Error("Could not tell whose thread this is");
        // Sequential on purpose: the paths carry Date.now() and a short
        // random suffix, and uploading in parallel made collisions
        // possible on the same millisecond.
        for (const a of attachments) {
          imagePaths.push(await uploadCommentImage(a.file, folder));
        }
      }
      await sbPost("exercise_comments", {
        item_id: itemId,
        author_id: user.id,
        author_role: profile.role,
        body: trimmed,
        image_urls: imagePaths,
      });
      setSending(false);

      // The slower follow-up writes don't block the UI: the comment
      // is already on screen, the user has moved on.
      if (profile.role === "coach") {
        // Replying as the coach IS the review for any pending form
        // check on this exercise — flip them to reviewed in one shot
        // so the inbox doesn't surface the same exercise twice.
        // The whole thread: the reply answers the exercise, whichever
        // session the video was sent from.
        sbPatch(
          `form_check_submissions?item_id=in.(${threadIds().join(",")})&status=eq.pending`,
          {
            status: "reviewed",
            reviewed_at: new Date().toISOString(),
          }
        ).catch(() => {
          // Non-fatal: comment is posted, coach can mark manually if
          // the auto-update silently failed.
        });

        // Ring the client's phone. Feedback is the whole point of the
        // thread, and until now it waited for them to come looking:
        // comments have their own unread system and never touched the
        // `notifications` table, so nothing ever pushed.
        void notifyClientOfComment(itemId, clientId);
      }
      markRead(user.id, threadIds());
      // Replace the temp row with the canonical one from the server.
      await load();
      if (attachments.length) {
        for (const a of attachments) URL.revokeObjectURL(a.preview);
        setSigned(({ [tempId]: _dropped, ...rest }) => rest);
      }
      // Let the parent inbox refetch so the resolved entry drops out.
      onReplied?.();
    } catch (e) {
      console.error(e);
      setComments((cs) => cs.filter((c) => c.id !== tempId));
      setBody(trimmed);
      // Hand the pictures back rather than making them find them again.
      if (attachments.length) setPending(attachments);
      setSendError(
        attachments.length
          ? "Could not send the images. Try again."
          : "Could not send."
      );
      setSending(false);
    }
  };

  // Editing a comment already sent. Coach only: Maxime asked for it on
  // 2026-11-28 (a typo or a cue to add, without deleting and reposting
  // and losing the order of the thread). The database already lets the
  // coach update any comment; a client still deletes and reposts. The
  // client is not notified again: it is the same message, corrected.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const startEdit = (c: Comment) => {
    setEditingId(c.id);
    setEditText(c.body ?? "");
    setEditError(null);
  };

  const saveEdit = async () => {
    if (!editingId || savingEdit) return;
    const target = comments.find((c) => c.id === editingId);
    const text = editText.trim();
    // A comment with no picture needs words; one with pictures may lose them.
    if (!text && !target?.image_urls?.length) return;
    if (text === (target?.body ?? "").trim()) {
      setEditingId(null);
      return;
    }
    setSavingEdit(true);
    setEditError(null);
    try {
      await sbPatch(`exercise_comments?id=eq.${editingId}`, { body: text });
      setComments((cs) =>
        cs.map((c) => (c.id === editingId ? { ...c, body: text } : c))
      );
      setEditingId(null);
    } catch (e) {
      console.error(e);
      setEditError("Could not save. Try again.");
    } finally {
      setSavingEdit(false);
    }
  };

  const remove = async (id: string) => {
    if (!confirm("Delete this comment?")) return;
    const target = comments.find((c) => c.id === id);
    try {
      await sbDelete(`exercise_comments?id=eq.${id}`);
      setComments((cs) => cs.filter((c) => c.id !== id));
      // Take the file with the message. Best-effort: the comment is
      // already gone, and an orphaned object must not look like a
      // failed delete.
      if (target?.image_urls?.length) {
        const token = getToken();
        if (token) {
          for (const path of target.image_urls) {
            void fetch(
              `${SUPABASE_URL}/storage/v1/object/comment-images/${path}`,
              {
                method: "DELETE",
                headers: {
                  apikey: SUPABASE_KEY,
                  Authorization: `Bearer ${token}`,
                },
              }
            ).catch(() => {});
          }
        }
      }
    } catch (e) {
      console.error(e);
    }
  };

  // Compute unread count (comments by the OTHER party created after last_read_at)
  const unread = comments.filter((c) => {
    if (c.author_id === user?.id) return false;
    const seen = readAt[c.item_id];
    if (!seen) return true;
    return new Date(c.created_at).getTime() > new Date(seen).getTime();
  }).length;

  const count = comments.length;

  // In archive mode the thread is just static reading material:
  // no toggle, no delete, no compose. We also skip rendering anything
  // when there's nothing to read so an empty exercise stays clean.
  if (readOnly) {
    if (loaded && comments.length === 0) return null;
    return (
      <div className="border-t border-border mt-2 pt-2 space-y-2">
        {loading && (
          <p className="text-xs text-muted-foreground">Loading…</p>
        )}
        {comments.map((c) => {
          const name =
            c.profiles?.first_name ??
            (c.author_role === "coach" ? "Coach" : "Client");
          return (
            <div
              key={c.id}
              className={`text-xs rounded-md px-3 py-2 border ${
                c.author_role === "coach"
                  ? "bg-accent/5 border-accent/20"
                  : "bg-muted/40 border-border"
              }`}
            >
              <div className="flex items-center justify-between mb-1">
                <span className="font-semibold">
                  {name}
                  <span className="ml-1 text-[10px] text-muted-foreground uppercase">
                    {c.author_role}
                  </span>
                </span>
                <span className="text-[10px] text-muted-foreground">
                  {new Date(c.created_at).toLocaleString("en-US", {
                    day: "numeric",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              </div>
              {c.body && <p className="whitespace-pre-wrap">{c.body}</p>}
              <CommentImages srcs={signed[c.id]} />
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="border-t border-border mt-2 pt-2">
      <button
        type="button"
        onClick={() => {
          setUserToggled(true);
          // Opening = the user wants to type. Closing = no focus
          // request needed.
          if (!open) focusOnOpenRef.current = true;
          setOpen(!open);
        }}
        className="text-xs text-muted-foreground hover:text-foreground inline-flex items-center gap-1 relative"
      >
        <MessageCircle size={12} />
        {open ? "Hide" : "Add a comment"}
        {!open && unread > 0 && (
          <span className="inline-flex items-center justify-center min-w-[16px] h-[16px] px-1 rounded-full bg-red-500 text-white text-[10px] font-bold">
            {unread}
          </span>
        )}
      </button>

      {/* Latest-message preview when collapsed in preview mode. The
          client lands on the most recent feedback to apply without
          having to expand the whole conversation. */}
      {previewLastOnly && !open && loaded && comments.length > 0 && (() => {
        const last = comments[comments.length - 1];
        const name =
          last.profiles?.first_name ??
          (last.author_role === "coach" ? "Coach" : "Client");
        return (
          <div
            className={`mt-2 text-xs rounded-md px-3 py-2 border ${
              last.author_role === "coach"
                ? "bg-accent/5 border-accent/20"
                : "bg-muted/40 border-border"
            }`}
          >
            <div className="flex items-center justify-between mb-1">
              <span className="font-semibold">
                {name}
                <span className="ml-1 text-[10px] text-muted-foreground uppercase">
                  {last.author_role}
                </span>
                {sessionLabel(last.item_id) && (
                  <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">
                    · {sessionLabel(last.item_id)}
                  </span>
                )}
              </span>
              <span className="text-[10px] text-muted-foreground">
                {new Date(last.created_at).toLocaleString("en-US", {
                  day: "numeric",
                  month: "short",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </span>
            </div>
            {last.body && (
              <p className="whitespace-pre-wrap">{last.body}</p>
            )}
            <CommentImages srcs={signed[last.id]} />
          </div>
        );
      })()}

      {open && (
        <div className="mt-2 space-y-2">
          {loading && <p className="text-xs text-muted-foreground">Loading…</p>}
          {!loading && comments.length === 0 && (
            <p className="text-xs text-muted-foreground italic">No comments yet.</p>
          )}
          {comments.map((c) => {
            const isMine = c.author_id === user?.id;
            const name =
              c.profiles?.first_name ?? (c.author_role === "coach" ? "Coach" : "Client");
            return (
              <div
                key={c.id}
                className={`text-xs rounded-md px-3 py-2 border ${
                  c.author_role === "coach"
                    ? "bg-accent/5 border-accent/20"
                    : "bg-muted/40 border-border"
                }`}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="font-semibold">
                    {name}
                    <span className="ml-1 text-[10px] text-muted-foreground uppercase">
                      {c.author_role}
                    </span>
                    {sessionLabel(c.item_id) && (
                      <span className="ml-1.5 text-[10px] font-normal text-muted-foreground">
                        · {sessionLabel(c.item_id)}
                      </span>
                    )}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-muted-foreground">
                      {new Date(c.created_at).toLocaleString("en-US", {
                        day: "numeric",
                        month: "short",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                    {isMine && profile?.role === "coach" && !readOnly && editingId !== c.id && (
                      <button
                        type="button"
                        onClick={() => startEdit(c)}
                        className="text-muted-foreground hover:text-foreground"
                        title="Edit"
                        aria-label="Edit comment"
                      >
                        <Pencil size={11} />
                      </button>
                    )}
                    {isMine && (
                      <button
                        onClick={() => remove(c.id)}
                        className="text-muted-foreground hover:text-red-600 dark:hover:text-red-400"
                        title="Delete"
                      >
                        <Trash2 size={11} />
                      </button>
                    )}
                  </div>
                </div>
                {editingId === c.id ? (
                  <div className="space-y-1.5">
                    <Textarea
                      value={editText}
                      onChange={(e) => setEditText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setEditingId(null);
                      }}
                      rows={3}
                      autoFocus
                      className="text-xs"
                    />
                    <div className="flex items-center justify-end gap-2">
                      {editError && (
                        <span className="text-[11px] text-red-700 dark:text-red-300 mr-auto">
                          {editError}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        disabled={savingEdit}
                        className="text-[11px] font-semibold text-muted-foreground hover:text-foreground px-2 py-1"
                      >
                        Cancel
                      </button>
                      <Button
                        type="button"
                        size="sm"
                        onClick={saveEdit}
                        disabled={
                          savingEdit ||
                          (!editText.trim() && !c.image_urls?.length)
                        }
                        className="h-7 text-[11px]"
                      >
                        {savingEdit ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          "Save"
                        )}
                      </Button>
                    </div>
                  </div>
                ) : (
                  c.body && <p className="whitespace-pre-wrap">{c.body}</p>
                )}
                <CommentImages srcs={signed[c.id]} />
              </div>
            );
          })}

          {/* Coach only: the client writes in their own language and has
              nothing to clean up. Sits above the field so the result is
              read before sending, never sent on its behalf. */}
          {profile?.role === "coach" && !readOnly && (
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={async () => {
                  const draft = body.trim();
                  if (!draft || rewriting) return;
                  setRewriting(true);
                  setRewriteError(null);
                  const res = await rewriteComment(draft, clientId);
                  setRewriting(false);
                  if (!res.ok || !res.text) {
                    setRewriteError(res.error || "Rewrite failed");
                    return;
                  }
                  setBeforeRewrite(draft);
                  setBody(res.text);
                }}
                disabled={!body.trim() || rewriting || sending}
                className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground hover:text-foreground border border-border rounded-full px-2.5 py-1 disabled:opacity-40"
                title="Clean up this draft in the client's language"
              >
                <Wand2 size={12} />
                {rewriting ? "Rewriting…" : "Clean up"}
              </button>
              {beforeRewrite !== null && !rewriting && (
                <button
                  type="button"
                  onClick={() => {
                    setBody(beforeRewrite);
                    setBeforeRewrite(null);
                  }}
                  className="text-[11px] text-muted-foreground hover:text-foreground underline"
                >
                  Undo
                </button>
              )}
              {rewriteError && (
                <span className="text-[11px] text-red-700 dark:text-red-300">{rewriteError}</span>
              )}
            </div>
          )}

          {/* What is about to be sent, and why it might not have been.
              Shown above the field so it is read before the send. */}
          {(pending.length > 0 || sendError) && (
            <div className="pt-1">
              {pending.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {pending.map((p, i) => (
                    <div key={p.preview} className="relative">
                      <img
                        src={p.preview}
                        alt={`To send ${i + 1}`}
                        className="rounded-md border border-border max-h-32 w-auto"
                      />
                      <button
                        type="button"
                        onClick={() => removePending(i)}
                        className="absolute -top-1.5 -right-1.5 rounded-full bg-foreground text-white p-1"
                        title="Remove image"
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {sendError && (
                <p className="text-[11px] text-red-700 dark:text-red-300 mt-1">{sendError}</p>
              )}
            </div>
          )}

          <form onSubmit={send} className="flex gap-2 pt-1">
            <input
              ref={imageInput}
              type="file"
              accept="image/*"
              className="hidden"
              multiple
              onChange={(e) => pickImages(e.target.files)}
            />
            <Textarea
              ref={textareaRef}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={(e) => {
                // With a real keyboard, Enter sends and Shift+Enter adds a
                // newline. On a touch keyboard that shortcut has no escape
                // hatch (there is no Shift to hold), so Enter behaves the
                // way every messaging app does: it breaks the line, and the
                // send button sends.
                if (touchInput) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if ((body.trim() || pending.length) && !sending) {
                    void send(e as unknown as FormEvent);
                  }
                }
              }}
              placeholder={
                touchInput
                  ? "Write a comment…"
                  : "Write a comment…  (Shift+Enter for new line)"
              }
              rows={2}
              className="text-xs flex-1"
            />
            <div className="flex gap-1 self-end">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => imageInput.current?.click()}
                disabled={sending || pending.length >= MAX_IMAGES}
                title={
                  pending.length >= MAX_IMAGES
                    ? `Up to ${MAX_IMAGES} images`
                    : "Attach images"
                }
              >
                <ImagePlus size={14} />
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={sending || (!body.trim() && pending.length === 0)}
              >
                {sending ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Send size={14} />
                )}
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

export default ExerciseComments;
