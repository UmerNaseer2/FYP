/**
 * @jest-environment jsdom
 */
import "@testing-library/jest-dom";
import { cleanup, render, screen } from "@testing-library/react";

import DemoPage from "@/app/demo/page";

// The page the FYP poster's QR code opens. Anyone can reach it without signing
// in (lib/public-paths.ts), so it may only show the name and the one button
// that goes to the demo site.

afterEach(cleanup);

describe("the demo page", () => {
  it("names the product", () => {
    render(<DemoPage />);
    expect(screen.getByRole("heading", { name: "Schema Studio" })).toBeInTheDocument();
  });

  it("has one button, and it goes to the demo site", () => {
    render(<DemoPage />);
    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "https://schema-studio-demo.vercel.app",
    ]);
    expect(links[0]).toHaveTextContent("Start the demo");
  });

  it("asks the server for nothing", () => {
    const fetchSpy = jest.fn();
    const before = global.fetch;
    global.fetch = fetchSpy as unknown as typeof fetch;
    try {
      render(<DemoPage />);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      global.fetch = before;
    }
  });
});
