import fs from "node:fs";
import path from "node:path";

/**
 * Ad blockers hide any element whose class name is on their lists, on every
 * website. EasyList, the list nearly all of them use, hides `.ad-panel`,
 * `.ad-note`, `.ad-bar`, `.ad-stack`, `.ad-tag` and `.ad-title`. The Admin
 * page once used exactly those names, so a tester with an ad blocker saw
 * every Admin tab empty while nobody else could reproduce it.
 *
 * This test reads every stylesheet and every string in the app's code and
 * fails on a class name an ad blocker is likely to hide.
 */

const ROOT = path.join(__dirname, "..");
const FOLDERS = ["app", "components", "lib", "hooks"];

/**
 * Has "ad", "ads" or "adv" as a whole part of the name (ad-panel, box-ad,
 * is-ad, header_ads, adv-box), or a part that names adverts or sponsors.
 * Parts are split by dashes and underscores, the way the blockers' generic
 * rules match. "load-more" and "is-add" pass: their parts are not "ad".
 */
const RISKY = /(^|[-_])(ads?|adv|advert\w*|sponsor\w*)([-_]|$)/i;
/** Ordinary words that match RISKY but are never class names. */
const ALLOWED = new Set(["ad-hoc"]);

function filesUnder(folder: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else if (/\.(css|ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Class names in a stylesheet, without comments or url(...) values. */
function cssClasses(text: string): string[] {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/url\([^)]*\)/g, "");
  return [...clean.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)].map((m) => m[1]);
}

/** Every word inside a quoted string or template, the places class names live. */
function stringWords(text: string): string[] {
  const words: string[] = [];
  for (const m of text.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)) {
    const body = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, " ");
    words.push(...body.split(/\s+/).filter((w) => /^-?[A-Za-z_][\w-]*$/.test(w)));
  }
  return words;
}

describe("class names stay clear of ad blockers", () => {
  it("uses no class name an ad blocker would hide", () => {
    const found: string[] = [];
    for (const folder of FOLDERS) {
      for (const file of filesUnder(path.join(ROOT, folder))) {
        const text = fs.readFileSync(file, "utf8");
        const names = file.endsWith(".css") ? cssClasses(text) : stringWords(text);
        for (const name of names) {
          if (RISKY.test(name) && !ALLOWED.has(name)) {
            found.push(`${path.relative(ROOT, file)}: ${name}`);
          }
        }
      }
    }
    expect([...new Set(found)]).toEqual([]);
  });

  it("would catch the names that once blanked the Admin page", () => {
    for (const name of ["ad-panel", "ad-note", "ad-bar", "ad-stack", "ad-tag", "ad-title"]) {
      expect(RISKY.test(name)).toBe(true);
    }
    expect(RISKY.test("adm-panel")).toBe(false);
    expect(RISKY.test("address")).toBe(false);
  });
});
