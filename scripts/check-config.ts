import { checkDeploymentConfig } from "../src/server/config-check";

// The first step of `npm run vercel-build`: checks every setting the deployment will run with
// (src/server/config-check.ts) before anything is migrated or built. A problem fails the build, so
// the previous deployment stays live. What it prints names variables, never their values.
async function main() {
  const { problems, notes } = await checkDeploymentConfig(process.env);
  for (const note of notes) console.log(`Note: ${note}`);
  if (problems.length > 0) {
    console.error("Settings check failed. Fix this in Vercel (Settings, then Environment Variables), then redeploy:");
    for (const problem of problems) console.error(`- ${problem}`);
    process.exit(1);
  }
  console.log("Settings check passed.");
}

main().catch((error) => {
  // Only the class: an unexpected error's message could hold a setting's value.
  console.error("Settings check failed:", error instanceof Error ? error.name : "unknown error");
  process.exit(1);
});
