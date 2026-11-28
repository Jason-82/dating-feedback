"use client";

import "./globals.css";

// Shown when the root layout itself fails. Styled with classes (Next's default uses inline styles,
// which the CSP blocks). It must render its own <html> and <body>.
export default function GlobalError({ retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <html lang="en">
      <body className="min-h-full bg-background text-foreground">
        <main className="mx-auto w-full max-w-md px-4 py-16">
          <h1 className="text-2xl font-semibold tracking-tight">Something went wrong</h1>
          <p className="mt-2 text-muted">Please try again in a moment.</p>
          <button
            type="button"
            onClick={() => retry()}
            className="mt-6 min-h-11 rounded-xl bg-accent px-4 text-sm font-medium text-accent-foreground"
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
