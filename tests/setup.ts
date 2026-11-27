// Global test setup. Tests must never reach real providers or the network.
process.env.APP_ENV = "test";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.DATABASE_URL;
