/**
 * Score d'exposition mesuré : bandes, libellé /100 et rendu honnête du NULL.
 * Aucun score n'est inventé quand la mesure est absente.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ExpositionScore, { bandeExposition, libelleExposition } from "../src/components/ExpositionScore";

const TEXTE = (html: string): string => html.replace(/<[^>]*>/g, "");

describe("ExpositionScore", () => {
  it("classe les bandes aux bornes exactes", () => {
    expect(bandeExposition(null)).toBe("non-scoree");
    expect(bandeExposition(undefined)).toBe("non-scoree");
    expect(bandeExposition(0)).toBe("basse");
    expect(bandeExposition(0.9299)).toBe("basse");
    expect(bandeExposition(0.93)).toBe("moyenne");
    expect(bandeExposition(0.9699)).toBe("moyenne");
    expect(bandeExposition(0.97)).toBe("haute");
    expect(bandeExposition(1)).toBe("haute");
  });

  it("affiche le score arrondi sur 100, ou l'absence de mesure", () => {
    expect(libelleExposition(null)).toBe("non scorée");
    expect(libelleExposition(0)).toBe("0/100");
    expect(libelleExposition(0.9299)).toBe("93/100");
    expect(libelleExposition(1)).toBe("100/100");
  });

  it("rend la bande, un title explicite et aucun chiffre pour NULL", () => {
    const absent = renderToStaticMarkup(createElement(ExpositionScore, { score: null }));
    expect(absent).toContain('data-band="non-scoree"');
    expect(absent).toContain("exposition cyber mesur");
    expect(absent).toContain("non scorée si absent");
    expect(TEXTE(absent)).toBe("non scorée");
    expect(TEXTE(absent)).not.toMatch(/\d/);

    const mesure = renderToStaticMarkup(createElement(ExpositionScore, { score: 0.9299 }));
    expect(mesure).toContain('data-band="basse"');
    expect(TEXTE(mesure)).toBe("93/100");
  });
});
