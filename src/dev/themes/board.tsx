import "@fontsource-variable/dm-sans/opsz.css";
import "@fontsource-variable/playfair-display/wght.css";
import { createRoot } from "react-dom/client";
import { THEMES } from "./themes";

const q = new URLSearchParams(location.search);
const theme = THEMES.find((t) => t.id === q.get("theme")) ?? THEMES[0];
const index = THEMES.indexOf(theme);
const W = 390, H = 844;
const Phone = ({ src, label }: { src: string; label: string }) => (
  <div>
    <p style={{ font: "500 15px 'DM Sans Variable'", color: "#6b665f", margin: "0 0 10px 4px" }}>{label}</p>
    <iframe src={src} width={W} height={H} style={{ border: 0, borderRadius: 36, background: "#fff", boxShadow: "0 10px 40px rgba(0,0,0,.12)", display: "block" }} />
  </div>
);
createRoot(document.getElementById("root")!).render(
  <div style={{ padding: "36px 44px 44px" }}>
    <div style={{ display: "flex", alignItems: "baseline", gap: 16 }}>
      <span style={{ font: "600 15px 'DM Sans Variable'", color: "#8a847b" }}>{index === 0 ? "Référence" : `Proposition ${index}`}</span>
      <h1 style={{ font: "700 40px 'Playfair Display Variable'", margin: 0, color: "#221f1b" }}>{theme.name}</h1>
    </div>
    <p style={{ font: "400 18px 'DM Sans Variable'", color: "#5f5a53", margin: "6px 0 14px" }}>{theme.note}</p>
    <div style={{ display: "flex", gap: 8, marginBottom: 28 }}>
      {theme.swatches.map((c, i) => (
        <span key={i} style={{ width: 34, height: 34, borderRadius: 999, background: c, border: "1px solid rgba(0,0,0,.12)" }} />
      ))}
    </div>
    <div style={{ display: "flex", gap: 36 }}>
      <Phone label="Accueil" src={`/mock-app.html?theme=${theme.id}&path=/app/home`} />
      <Phone label="Séance" src={`/mock-app.html?theme=${theme.id}&path=/app/today&scroll=520`} />
    </div>
  </div>
);
