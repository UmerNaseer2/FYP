"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { ChevronDownIcon, LockIcon } from "@/components/ui/icons";
import { useOrgHref } from "@/hooks/useOrg";
import { PAGES_MAP, type PagesMapEntry } from "@/lib/help";

type PagesMapProps = {
  /** Whether the fold starts open. It does on the Dashboard's Help. */
  startOpen?: boolean;
  /** Called when a page's name is pressed, so the Help panel can close. */
  onNavigate?: () => void;
  /** The pages this role can open ("/deploy"). Left out, every page is a link. */
  openPages?: ReadonlyArray<string>;
};

/**
 * "How the pages fit together": a fold at the bottom of every page's help.
 * The main road in order, then the pages around it, each with one line on
 * what it does. The words are in lib/help/pages-map.ts.
 */
export function PagesMap({ startOpen = false, onNavigate, openPages }: PagesMapProps) {
  const [isOpen, setIsOpen] = useState(startOpen);
  const bodyId = useId();
  // Links stay inside the organization the page is open in.
  const orgPath = useOrgHref();

  // A page this role cannot open is plain text with a lock, not a link that
  // lands on a refusal. The tour skips those pages the same way.
  const name = (page: PagesMapEntry) =>
    openPages && !openPages.includes(page.href) ? (
      <span className="help-map__name help-map__name--locked">
        {page.title}{" "}
        <span className="help-map__lock">
          <LockIcon size={13} aria-hidden="true" />
          Not open to your role
        </span>
      </span>
    ) : (
      <Link href={orgPath(page.href)} className="help-map__name" onClick={onNavigate}>
        {page.title}
      </Link>
    );

  return (
    <section className="help-map">
      <h5>
        <button
          type="button"
          className="help-map__toggle"
          aria-expanded={isOpen}
          aria-controls={bodyId}
          onClick={() => setIsOpen((was) => !was)}
        >
          How the pages fit together
          <ChevronDownIcon size={16} />
        </button>
      </h5>
      <div id={bodyId} className="help-map__body" hidden={!isOpen}>
        <p className="help-map__lead">The main road, in order, with the other pages around it.</p>
        <ol className="help-map__road" role="list" aria-label="The main road">
          {PAGES_MAP.road.map((page, index) => (
            <li key={page.href}>
              <span className="help-num" aria-hidden="true">
                {index + 1}
              </span>
              <div>
                {name(page)}
                {page.line}
              </div>
            </li>
          ))}
        </ol>
        <div className="help-map__around-title" id={`${bodyId}-around`}>
          Around it
        </div>
        <ul className="help-map__around" role="list" aria-labelledby={`${bodyId}-around`}>
          {PAGES_MAP.around.map((page) => (
            <li key={page.href}>
              {name(page)}
              {page.line}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
