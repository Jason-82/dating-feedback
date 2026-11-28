import Link from "next/link";

// Our own 404, styled with classes: Next's built-in one uses inline styles, which the CSP blocks.
export default function NotFound() {
  return (
    <main className="mx-auto w-full max-w-md flex-1 px-4 py-16">
      <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
      <p className="mt-2 text-muted">The page you were looking for isn&apos;t here.</p>
      <Link href="/" className="mt-6 inline-flex min-h-11 items-center text-accent underline-offset-4 hover:underline">
        Go to the home page
      </Link>
    </main>
  );
}
