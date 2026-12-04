/** Colour themes proposed for the app (dev only). Values are HSL triplets,
 *  as in src/index.css. Anything not set keeps the current value. */
export type Theme = {
  id: string;
  name: string;
  note: string;
  dark?: boolean;
  /** Page background when it differs from the cards (HSL). */
  page?: string;
  /** Extra rules for what the variables alone cannot express. */
  css?: string;
  vars: Record<string, string>;
  /** Swatches shown under the name: background, text, action, sections. */
  swatches: string[];
};

const light = (v: {
  bg: string; card: string; fg: string; muted: string; mutedFg: string; border: string;
  accent: string; accentFg?: string; primary?: string; primaryFg?: string;
  warm: [string, string]; work: [string, string]; heading?: string;
}) => ({
  "--background": v.bg,
  "--warm-white": v.bg,
  "--popover": v.bg,
  "--surface": v.card,
  "--card": v.card,
  "--surface-muted": v.muted,
  "--muted": v.muted,
  "--secondary": v.muted,
  "--sand": v.muted,
  "--foreground": v.fg,
  "--card-foreground": v.fg,
  "--popover-foreground": v.fg,
  "--secondary-foreground": v.fg,
  "--primary": v.primary ?? v.fg,
  "--primary-foreground": v.primaryFg ?? v.bg,
  "--muted-foreground": v.mutedFg,
  "--border": v.border,
  "--input": v.border,
  "--accent": v.accent,
  "--sunset": v.accent,
  "--ring": v.accent,
  "--accent-foreground": v.accentFg ?? "0 0% 100%",
  "--warmup-tick": v.warm[0],
  "--warmup-label": v.warm[1],
  "--workout-tick": v.work[0],
  "--workout-label": v.work[1],
  ...(v.heading ? { "--font-heading": v.heading } : {}),
});

export const THEMES: Theme[] = [
  {
    id: "current",
    name: "Actuel",
    note: "Ce que voient les clients aujourd'hui",
    vars: {},
    swatches: ["#FBF9F6", "#29251F", "#EB8A2F", "#1FA0E6", "#DD2828"],
  },
  {
    id: "sable",
    name: "Sable",
    note: "Fond sable chaud, cartes blanches, terracotta",
    page: "36 33% 93%",
    vars: light({
      bg: "36 33% 93%", card: "0 0% 100%", fg: "25 15% 14%", muted: "36 28% 89%",
      mutedFg: "28 10% 42%", border: "34 22% 84%", accent: "16 58% 50%",
      warm: ["84 22% 48%", "84 25% 30%"], work: ["16 58% 50%", "16 60% 38%"],
    }),
    swatches: ["#F2EDE5", "#29221C", "#C8643B", "#7B8E5E", "#C8643B"],
  },
  {
    id: "nuit",
    name: "Nuit",
    note: "Mode sombre, orange pour les actions",
    dark: true,
    vars: {
      "--warmup-tick": "200 75% 58%", "--warmup-label": "200 70% 68%",
      "--workout-tick": "8 75% 58%", "--workout-label": "8 75% 68%",
    },
    swatches: ["#181614", "#EFEBE4", "#EF8E39", "#4AB0E3", "#E8644A"],
  },
  {
    id: "foret",
    name: "Forêt",
    note: "Blanc, vert profond, sauge",
    vars: light({
      bg: "60 14% 98%", card: "0 0% 100%", fg: "150 20% 12%", muted: "90 12% 93%",
      mutedFg: "150 6% 42%", border: "90 10% 87%", accent: "152 40% 28%",
      primary: "152 40% 20%", primaryFg: "60 14% 98%",
      warm: ["90 20% 52%", "90 25% 32%"], work: ["152 40% 32%", "152 45% 24%"],
    }),
    swatches: ["#F9F9F7", "#192620", "#2B6449", "#7E9A68", "#2B7652"],
  },
  {
    id: "ocean",
    name: "Océan",
    note: "Blanc, bleu nuit, turquoise",
    vars: light({
      bg: "210 20% 98%", card: "0 0% 100%", fg: "220 35% 15%", muted: "205 25% 94%",
      mutedFg: "215 12% 45%", border: "210 18% 88%", accent: "184 65% 36%",
      primary: "222 45% 18%", primaryFg: "210 20% 98%",
      warm: ["184 55% 42%", "184 65% 28%"], work: ["222 55% 40%", "222 55% 30%"],
    }),
    swatches: ["#F9FAFB", "#19233A", "#208F96", "#30A3A8", "#2E4C9E"],
  },
  {
    id: "mono",
    name: "Monochrome",
    note: "Noir et blanc, une seule police",
    css: ".bg-foreground .bg-accent { background: #fff !important; color: #111 !important; }",
    vars: light({
      bg: "0 0% 100%", card: "0 0% 100%", fg: "0 0% 7%", muted: "0 0% 95%",
      mutedFg: "0 0% 42%", border: "0 0% 89%", accent: "0 0% 7%",
      warm: ["0 0% 60%", "0 0% 38%"], work: ["0 0% 7%", "0 0% 7%"],
      heading: "'DM Sans Variable', sans-serif",
    }),
    swatches: ["#FFFFFF", "#121212", "#121212", "#999999", "#121212"],
  },
];
