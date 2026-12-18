// Design system Astryx : la cascade doit s'exécuter avant le graphe de
// modules de l'app — les feuilles des composants s'injectent après ces
// déclarations, jamais avant le reset ni les variables du thème.
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "@astryxdesign/theme-stone/fonts.css";
import "@astryxdesign/theme-stone/theme.css";
// Feuille de base MapLibre : servie localement par Vite, donc disponible
// hors ligne. Elle précède le pont `styles.css`, dernière cascade Astryx.
import "maplibre-gl/dist/maplibre-gl.css";
import { InternationalizationProvider } from "@astryxdesign/core";
import frFR from "@astryxdesign/core/locales/fr-FR.generated.js";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <InternationalizationProvider locale="fr-FR" messages={{ "fr-FR": frFR }}>
    <App />
  </InternationalizationProvider>,
);
