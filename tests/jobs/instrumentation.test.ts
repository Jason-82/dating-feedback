import { afterEach, describe, expect, it, vi } from "vitest";
import { startInProcessJobLoop } from "@/server/jobs/worker";
import { register } from "@/instrumentation";

// register() only decides whether to hand over to the start-once guard (covered in worker.test.ts).
vi.mock("@/server/jobs/worker", () => ({ startInProcessJobLoop: vi.fn(async () => null) }));

describe("instrumentation register()", () => {
  const originalRuntime = process.env.NEXT_RUNTIME;

  afterEach(() => {
    if (originalRuntime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = originalRuntime;
    vi.mocked(startInProcessJobLoop).mockClear();
  });

  it("does nothing in the Edge runtime, or outside Next.js", async () => {
    process.env.NEXT_RUNTIME = "edge";
    await register();
    delete process.env.NEXT_RUNTIME;
    await register();
    expect(startInProcessJobLoop).not.toHaveBeenCalled();
  });

  it("in the Node.js server, hands the process environment to the start-once guard", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    await register();
    await register();
    expect(startInProcessJobLoop).toHaveBeenCalledTimes(2);
    expect(startInProcessJobLoop).toHaveBeenCalledWith({ env: process.env });
  });

  it("lets a failed start surface, so a broken database isn't silently ignored", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    vi.mocked(startInProcessJobLoop).mockRejectedValueOnce(new Error("database did not open"));
    await expect(register()).rejects.toThrow("database did not open");
  });
});
