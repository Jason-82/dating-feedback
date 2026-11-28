"use client";

/**
 * A page that failed to load, anywhere without an error page of its own (the requester app, sign-in,
 * onboarding). It renders inside the root layout, so the page keeps its frame, and in the test
 * environment its banner. Shows no error text: a server error arrives as a generic message anyway.
 */
export default function AppError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <main className="mx-auto w-full max-w-md flex-1 px-4 py-16">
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
  );
}
