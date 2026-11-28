// Global test setup. Tests must never reach real providers or the network.
process.env.APP_ENV = "test";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.DATABASE_URL;
// The names the Supabase–Vercel integration sets, and the migration URL: none may point a test at a real database.
delete process.env.POSTGRES_URL;
delete process.env.POSTGRES_URL_NON_POOLING;
delete process.env.DATABASE_MIGRATION_URL;
// Set on Vercel's machines; tests that need it pass it in explicitly.
delete process.env.VERCEL;
