/**
 * The entrance animations of the target picker and of the Stop tracking error
 * on Drift (U9).
 *
 * Their keyframes start from opacity 0. Declared on the plain rule, anything
 * that never runs the animation to its end leaves the panel, its rows or the
 * error invisible. So each one may be asked for only inside
 * `@media (prefers-reduced-motion: no-preference)`: everywhere else the
 * element is just there, fully visible.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const STYLES = join(__dirname, "..", "app", "styles");

/** The keyframe sets that start from invisible, per file. */
const ENTRANCES: Record<string, string[]> = {
  "atelier-picker.css": ["tp-drop", "tp-from-right", "tp-from-left", "tp-row"],
  "atelier-drift.css": ["dr-stop-in"],
};

/** The file with comments and every `@media (...no-preference) { ... }` block cut out. */
function outsideMotionBlocks(css: string): string {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let out = "";
  let at = 0;
  const opener = /@media\s*\(\s*prefers-reduced-motion\s*:\s*no-preference\s*\)\s*\{/g;
  for (let match = opener.exec(bare); match; match = opener.exec(bare)) {
    out += bare.slice(at, match.index);
    let depth = 1;
    let i = opener.lastIndex;
    for (; i < bare.length && depth > 0; i++) {
      if (bare[i] === "{") depth++;
      else if (bare[i] === "}") depth--;
    }
    at = i;
    opener.lastIndex = i;
  }
  return out + bare.slice(at);
}

/** Every `animation:` / `animation-name:` value in this piece of CSS. */
function animationValues(css: string): string[] {
  return [...css.matchAll(/animation(?:-name)?\s*:\s*([^;}]+)/g)].map((match) => match[1]);
}

describe.each(Object.entries(ENTRANCES))("%s", (file, names) => {
  const css = readFileSync(join(STYLES, file), "utf8");

  it.each(names)("starts %s from invisible, so the check below means something", (name) => {
    const frames = new RegExp(`@keyframes\\s+${name}\\s*\\{\\s*from\\s*\\{[^}]*opacity:\\s*0`);
    expect(css).toMatch(frames);
  });

  it.each(names)("asks for %s only where motion is welcome", (name) => {
    const used = (values: string[]) => values.filter((value) => new RegExp(`\\b${name}\\b`).test(value));
    // Used somewhere, and never outside the no-preference block.
    expect(used(animationValues(css)).length).toBeGreaterThan(0);
    expect(used(animationValues(outsideMotionBlocks(css)))).toEqual([]);
  });
});
