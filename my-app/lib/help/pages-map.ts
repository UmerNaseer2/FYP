// How the pages fit together: the main road, in order, and the pages around
// it. The Help panel shows this in a fold at the bottom of every page's help
// (components/help/PagesMap.tsx).

/** One page on the map: its address without the organization, its menu name and one line on what it does. */
export type PagesMapEntry = { href: string; title: string; line: string };

export const PAGES_MAP: { road: PagesMapEntry[]; around: PagesMapEntry[] } = {
  /** The main road: the work, in the order it happens. */
  road: [
    { href: "/connections", title: "Connections", line: "Add your databases once." },
    { href: "/compare", title: "Compare & Author", line: "See what differs and get the script that fixes it." },
    { href: "/script-editor", title: "Script Editor", line: "Check the script and save it as a numbered version." },
    { href: "/deploy", title: "Deploy", line: "Rehearse it, then run it on your databases." },
  ],
  /** The pages around the road. They can be used at any time. */
  around: [
    { href: "/visualizer", title: "Visualizer", line: "See a schema as a map of tables." },
    { href: "/versionsync", title: "Version Sync", line: "Copy versions to a schema that is behind." },
    { href: "/drift", title: "Drift", line: "Spot changes nobody shipped." },
    { href: "/performance", title: "Performance", line: "Find slow spots. No query needed." },
    { href: "/history", title: "History", line: "Everything that ran, in one list." },
    { href: "/requests", title: "Requests", line: "Ask for a step your role does not allow." },
  ],
};

/** The page whose Help shows the map already open: the Dashboard. */
export const PAGES_MAP_OPEN_ON = "/studio";
