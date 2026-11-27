import type { Metadata, Viewport } from "next";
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

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
