import type { HelpFlow as Flow } from "@/lib/help";

/**
 * The "How it works" strip: a page in four short steps, lit one after
 * another. The motion is CSS only (app/styles/atelier-help.css) and stands
 * still when the computer asks for less motion. It is an ordered list, so a
 * screen reader reads the steps in order.
 */
export function HelpFlow({ flow }: { flow: Flow }) {
  return (
    <section className="help-flow" data-help-flow="">
      <div className="help-flow__head">
        <h5>How it works</h5>
        <span className="help-flow__pace">one step every 2 seconds</span>
      </div>
      <ol className="help-flow__steps" role="list">
        {flow.map((step, index) => (
          <li key={step}>
            {/* The list already gives the number; this one is only drawn. */}
            <span className="help-num" aria-hidden="true">
              {index + 1}
            </span>
            <span className="help-flow__text">{step}</span>
          </li>
        ))}
      </ol>
      <div className="help-flow__track" aria-hidden="true">
        <div className="help-flow__bar" />
      </div>
    </section>
  );
}
