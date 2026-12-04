// Dev only: the real app (real screens, real CSS) on made-up data, in one
// of the proposed themes. Nothing leaves the machine and no account is
// signed into: the session below is accepted only by these mocks.
// /mock-app.html?theme=sable&path=/app/today
import "@fontsource-variable/dm-sans/opsz.css";
import "@fontsource-variable/playfair-display/wght.css";
import "@/index.css";
import { createRoot } from "react-dom/client";
import { THEMES } from "./themes";

const q = new URLSearchParams(location.search);
const theme = THEMES.find((t) => t.id === q.get("theme")) ?? THEMES[0];
const path = q.get("path") ?? "/app/home";

localStorage.setItem("ldmove-theme", theme.dark ? "dark" : "light");
const style = document.createElement("style");
const decl = Object.entries(theme.vars).map(([k, v]) => `${k}: ${v};`).join(" ");
style.textContent = `:root, .dark { ${decl} } html, body { scrollbar-width: none; } ::-webkit-scrollbar { display: none; }`;
if (theme.css) style.textContent += " " + theme.css;
if (theme.page) {
  style.textContent += ` .min-h-screen.bg-surface, header.bg-surface, nav.bg-surface { background: hsl(${theme.page}) !important; }
    .bg-gradient-to-t.from-surface { background-image: linear-gradient(to top, hsl(${theme.page}) 60%, transparent) !important; }`;
}
document.head.appendChild(style);
// ?scroll=N shows the screen further down, e.g. the workout part.
const scroll = Number(q.get("scroll") ?? 0);
if (scroll) {
  const t = setInterval(() => window.scrollTo(0, scroll), 200);
  setTimeout(() => clearInterval(t), 4000);
}

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string;
const ME = "00000000-0000-4000-8000-000000000001";
const COACH = "00000000-0000-4000-8000-000000000002";
const PROGRAM = {
  id: "p1", slug: "block-3", title: "Block 3", description: null, type: "custom",
  duration_weeks: null, assigned_client_id: ME, is_published: true, is_archived: false,
  created_at: "2026-11-20T08:00:00Z", published_at: "2026-11-20T08:00:00Z",
};
let order = 0;
const item = (week: string, name: string, sets: number | null, reps: string | null, notes: string | null = null, group: string | null = null, rest = 90) => ({
  id: `${week}-${order}`, week_id: week, order_index: order++, custom_name: name, sets, reps,
  rest_seconds: rest, notes, video_url: "https://example.com/demo.mp4", group_name: group,
  exercise: { description: null },
});
const done = (id: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    program_item_id: id, session_run_id: "run1", session_date: "2026-12-01",
    completed_at: "2026-12-01T09:00:00Z", set_number: i + 1, reps_done: 8, weight_kg: null,
  }));
const W1 = [
  item("w1", "[WARMUP] Shoulder dislocates", 2, "10"),
  item("w1", "[WORKOUT] Ring rows", 3, "8", "Tempo: 2-1-2"),
  item("w1", "[WORKOUT] Push up", 3, "10"),
];
const W2 = [
  item("w2", "[WARMUP] Wrist circles", 1, "30s"),
  item("w2", "[WARMUP] Scapula push up", 2, "10", "Lock the elbows, move only the shoulder blades."),
  item("w2", "[WORKOUT] Chest to wall handstand", 3, "30s", "Load: BW | Stack your hips over your shoulders.", "Superset 1"),
  item("w2", "[WORKOUT] Pike push up", 3, "8", "Tempo: 3-1-1 | Load: BW", "Superset 1"),
  item("w2", "[WORKOUT] L-sit on parallettes", 4, "10s", "Push the floor away, knees locked."),
  item("w2", "[WORKOUT] Hollow body hold", 3, "30s"),
];
const W3 = [
  item("w3", "[WARMUP] Deep squat hold", 1, "60s"),
  item("w3", "[WORKOUT] Back squat", 4, "5", "Load: 60kg"),
];
const WEEKS = [
  { id: "w1", program_id: "p1", week_number: 1, title: "Upper", notes: null, items: W1 },
  { id: "w2", program_id: "p1", week_number: 2, title: "Handstand 1", notes: null, items: W2 },
  { id: "w3", program_id: "p1", week_number: 3, title: "Legs", notes: null, items: W3 },
].map(({ items, ...w }) => ({
  ...w,
  program_items: items.map((it) => ({
    ...it,
    workout_logs: w.id === "w1" ? done(it.id, it.sets ?? 1) : [],
  })),
}));
const COMMENTS = [{
  id: "c1", item_id: "w1-1", author_id: COACH, author_role: "coach",
  body: "Great control on the rows. Next time slow the way down to 3 seconds.",
  image_urls: null, parent_id: null, created_at: "2026-12-01T12:00:00Z", dismissed_at: null,
  profiles: { first_name: "Maxime", last_name: "Ledieu" },
  program_items: { custom_name: "[WORKOUT] Ring rows", week_id: "w1" },
}];

const expires = Math.floor(Date.now() / 1000) + 864000;
const session = { access_token: "mock", refresh_token: "mock", expires_at: expires, user: { id: ME, email: "sam@example.com" } };
localStorage.setItem("ldmove-session", JSON.stringify(session));
const json = (d: unknown) => new Response(JSON.stringify(d), { status: 200, headers: { "Content-Type": "application/json" } });
const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith(SUPABASE_URL)) return realFetch(input, init);
  const p = decodeURIComponent(url.slice(SUPABASE_URL.length));
  const method = (init?.method ?? "GET").toUpperCase();
  if (p.startsWith("/auth/v1/token")) return json({ ...session, expires_in: 864000 });
  if (p.startsWith("/auth/v1/user")) return json(session.user);
  if (method !== "GET") return json([]);
  if (p.startsWith("/rest/v1/profiles")) return json([{ id: ME, email: "sam@example.com", role: "client", first_name: "Sam", last_name: "Taylor", avatar_url: null, language: "en", tour_seen_at: "2026-11-20T08:00:00Z" }]);
  if (p.startsWith("/rest/v1/programs")) return json([PROGRAM]);
  if (p.startsWith("/rest/v1/program_weeks")) return json(WEEKS);
  if (p.startsWith("/rest/v1/exercise_comments")) return json(p.includes("author_role=eq.coach") ? COMMENTS : []);
  if (p.startsWith("/rest/v1/client_intakes")) return json([{ locked_at: "2026-11-10T08:00:00Z", handstand: "freestanding_5_15" }]);
  if (p.startsWith("/rest/v1/assessment_videos")) return json([{ id: "a1" }]);
  return json([]);
};
history.replaceState(null, "", path);
const { default: App } = await import("@/App");
createRoot(document.getElementById("root")!).render(<App />);
