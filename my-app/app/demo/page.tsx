import type { Metadata } from "next";
import { BrandMark } from "@/components/ui/BrandMark";

/**
 * The live demo, at the address the FYP poster's QR code opens.
 *
 * The demo itself is its own small site (three short hands-on stories, no
 * sign-in), so this page is one button that goes there. A button rather than
 * a redirect, so the person who scanned the code chooses to go.
 *
 * Anyone can open it (lib/public-paths.ts), signed in or not, so it must never
 * show anything that belongs to an organization or a person. It reads nothing
 * and calls nothing.
 */
export const metadata: Metadata = {
  title: "Live demo | Schema Studio",
};

const DEMO_SITE = "https://schema-studio-demo.vercel.app";

export default function DemoPage() {
  return (
    <main
      style={{
        minHeight: "100dvh",
        display: "grid",
        placeItems: "center",
        alignContent: "center",
        gap: 32,
        padding: "24px 16px",
        background: "var(--bg)",
        color: "var(--ink)",
        fontFamily: "var(--sans), ui-sans-serif, system-ui",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <BrandMark size={40} />
        <h1
          style={{
            margin: 0,
            fontFamily: "var(--display)",
            fontSize: 28,
            fontWeight: 800,
            letterSpacing: "-0.01em",
            whiteSpace: "nowrap",
          }}
        >
          Schema Studio
        </h1>
      </div>
      <a
        href={DEMO_SITE}
        className="btn btn-primary btn-lg"
        style={{ minHeight: 56, padding: "0 36px", fontSize: 17 }}
      >
        Start the demo
      </a>
    </main>
  );
}
