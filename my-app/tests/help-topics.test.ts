/**
 * The help text (lib/help): one file per page, shown by the Help panel.
 *
 * The first test is the one that matters most. A page added to the menu with
 * no help entry would open the general help instead, and nobody would notice.
 * The rest keep each entry useful: a short blurb for the page header, real
 * steps, the page's words explained, and at least one common problem.
 */
import { NAV_ITEMS } from "@/components/studio/nav";
import {
  BLURB_MAX_WORDS,
  GENERAL_HELP,
  HELP_TOPICS,
  PAGES_MAP,
  PAGES_MAP_OPEN_ON,
  helpForPage,
  helpForPath,
  stepTarget,
  stepText,
} from "@/lib/help";

const ALL_TOPICS = [...Object.entries(HELP_TOPICS), ["general", GENERAL_HELP] as const];

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

describe("help topics", () => {
  test("every page in the menu has a help entry", () => {
    const missing = NAV_ITEMS.filter((item) => !HELP_TOPICS[item.href]).map((item) => item.href);
    expect(missing).toEqual([]);
  });

  test("a menu page's help carries the same name as the menu", () => {
    for (const item of NAV_ITEMS) {
      expect(HELP_TOPICS[item.href].title).toBe(item.label);
    }
  });

  test.each(ALL_TOPICS)("%s: the blurb fits the page header", (_page, topic) => {
    expect(wordCount(topic.blurb)).toBeGreaterThan(0);
    expect(wordCount(topic.blurb)).toBeLessThanOrEqual(BLURB_MAX_WORDS);
  });

  test.each(ALL_TOPICS)("%s: says what the page is for, the steps, the words and a problem", (_page, topic) => {
    expect(wordCount(topic.purpose)).toBeGreaterThanOrEqual(8);
    expect(topic.steps.length).toBeGreaterThanOrEqual(2);
    expect(topic.terms.length).toBeGreaterThanOrEqual(1);
    expect(topic.problems.length).toBeGreaterThanOrEqual(1);
    for (const entry of topic.terms) {
      expect(entry.term.trim()).not.toBe("");
      expect(entry.meaning.trim()).not.toBe("");
    }
    for (const entry of topic.problems) {
      expect(entry.problem.trim()).not.toBe("");
      expect(entry.fix.trim()).not.toBe("");
    }
  });

  test.each(ALL_TOPICS)("%s: nothing is said twice, and no long dashes", (_page, topic) => {
    // The panel uses each line as its React key, so a repeat would also warn.
    const lines = [
      ...topic.steps.map(stepText),
      ...topic.terms.map((entry) => entry.term),
      ...topic.problems.map((entry) => entry.problem),
      ...(topic.sections ?? []).map((section) => section.title),
      ...(topic.sections ?? []).flatMap((section) => section.body),
    ];
    expect(new Set(lines).size).toBe(lines.length);
    expect(JSON.stringify(topic)).not.toMatch(/[–—]/);
  });

  // The pages a tester could not tell apart each get a "How it works" strip.
  const FLOW_PAGES = [
    "/connections",
    "/compare",
    "/visualizer",
    "/script-editor",
    "/deploy",
    "/versionsync",
    "/drift",
    "/performance",
    "/history",
    "/requests",
  ];

  test.each(FLOW_PAGES)("%s: has a How it works flow", (page) => {
    expect(HELP_TOPICS[page].flow).toBeDefined();
  });

  test.each(ALL_TOPICS)("%s: a flow is four short steps, each said once, with no long dashes", (_page, topic) => {
    if (!topic.flow) return;
    expect(topic.flow).toHaveLength(4);
    expect(new Set(topic.flow).size).toBe(4);
    for (const step of topic.flow) {
      expect(wordCount(step)).toBeGreaterThan(0);
      expect(wordCount(step)).toBeLessThanOrEqual(12);
      expect(step).not.toMatch(/[–—]/);
    }
  });

  test("the map of the pages: the main road in order, the rest around it", () => {
    expect(PAGES_MAP.road.map((page) => page.title)).toEqual([
      "Connections",
      "Compare & Author",
      "Script Editor",
      "Deploy",
    ]);
    expect(PAGES_MAP.around.map((page) => page.title)).toEqual([
      "Visualizer",
      "Version Sync",
      "Drift",
      "Performance",
      "History",
      "Requests",
    ]);
    expect(HELP_TOPICS[PAGES_MAP_OPEN_ON].title).toBe("Dashboard");
  });

  test("every page on the map is a real page, under its menu name, with one line and no long dashes", () => {
    for (const page of [...PAGES_MAP.road, ...PAGES_MAP.around]) {
      expect(HELP_TOPICS[page.href]?.title).toBe(page.title);
      expect(wordCount(page.line)).toBeGreaterThan(0);
      expect(page.line).not.toMatch(/[–—]/);
    }
  });

  test("Version Sync says what a version is, and keeps its Show me anchors", () => {
    const topic = HELP_TOPICS["/versionsync"];
    expect(topic.blurb).toBe("Copy the versions one schema has onto another that is behind, so the one behind catches up.");
    expect(topic.terms.find((entry) => entry.term === "Version")?.meaning).toBe(
      "Deploy, Quick run and replays here record a version each time they run a script. " +
        "Versions live in script groups: one group per Migration name, each new version numbered after the last."
    );
    const targets = topic.steps.map(stepTarget).join(" ");
    for (const name of ["sync-pickers", "sync-swap", "sync-missing"]) {
      expect(targets).toContain(`[data-tour="${name}"]`);
    }
  });

  test("every page's help is named after its page, with no slogan in the way", () => {
    expect(HELP_TOPICS["/history"].title).toBe("History");
    expect(HELP_TOPICS["/admin"].title).toBe("Admin");
    expect(HELP_TOPICS["/requests"].title).toBe("Requests");
  });

  test.each(ALL_TOPICS)("%s: a step's Show me target is a named anchor the page can carry", (_page, topic) => {
    for (const step of topic.steps) {
      const target = stepTarget(step);
      if (target === null) continue;
      // The name comes first, so a page only has to add data-tour="name".
      expect(target).toMatch(/^\[data-tour="[a-z-]+"\]/);
      expect(stepText(step).trim()).not.toBe("");
    }
  });

  test("a step is plain words, or words with a target", () => {
    expect(stepText("Do this.")).toBe("Do this.");
    expect(stepTarget("Do this.")).toBeNull();
    expect(stepText({ text: "Press Run.", target: ".run" })).toBe("Press Run.");
    expect(stepTarget({ text: "Press Run.", target: ".run" })).toBe(".run");
  });

  test("the help for a path sets the organization aside", () => {
    expect(helpForPath("/acme/deploy")).toBe(HELP_TOPICS["/deploy"]);
    expect(helpForPath("/deploy")).toBe(HELP_TOPICS["/deploy"]);
    expect(helpForPath("/acme/schemas/12")).toBe(HELP_TOPICS["/schemas"]);
  });

  test("a page with no help of its own gets the general help", () => {
    expect(helpForPath("/acme/nowhere")).toBe(GENERAL_HELP);
    expect(helpForPage("/nowhere")).toBe(GENERAL_HELP);
  });
});
