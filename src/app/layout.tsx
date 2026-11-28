import type { Metadata, Viewport } from "next";
import { TestEnvironmentBanner } from "./_components/TestEnvironmentBanner";
import "./globals.css";

// Every page is rendered per request: pages are private or per-link, and the CSP nonce set in
// src/proxy.ts is only applied to dynamically rendered pages.
export const dynamic = "force-dynamic";

// Generic metadata on purpose: link previews in messaging apps must not reveal anything.
export const metadata: Metadata = {
  title: process.env.APP_NAME ?? "Date Feedback",
  description: "Anonymous, pooled feedback after dates.",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#fbfaf8" },
    { media: "(prefers-color-scheme: dark)", color: "#141312" },
  ],
};

/**
 * Page errors are caught inside this layout (app/error.tsx and each section's error.tsx), so the test
 * environment's banner sits above every page, error and not-found pages included.
 */
export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full flex flex-col">
        <TestEnvironmentBanner />
        {children}
      </body>
    </html>
  );
}
