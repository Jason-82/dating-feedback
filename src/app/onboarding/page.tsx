import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { PRONOUNS, type Pronoun } from "@/lib/domain";
import { getAppContext } from "@/server/context";
import { requirePageRequester } from "../_lib/session";
import { OnboardingFlow } from "./_components/OnboardingFlow";

export const metadata: Metadata = { title: "Set up your account" };

/** Spec: Requester: setup, steps 2 and 3. Signed in but not yet onboarded; anyone already set up goes to the dashboard. */
export default async function OnboardingPage() {
  const user = await requirePageRequester({ onboarded: false });
  if (user.onboardedAt !== null) redirect("/dashboard");
  const { config } = await getAppContext();

  return (
    <main className="mx-auto w-full max-w-md flex-1 px-4 pb-16 pt-10">
      <p className="flex min-h-11 items-center text-sm font-semibold tracking-tight">{config.appName}</p>
      <div className="mt-4">
        <OnboardingFlow initialFirstName={user.firstName ?? ""} initialPronoun={asPronoun(user.pronoun)} />
      </div>
    </main>
  );
}

function asPronoun(value: string | null): Pronoun | null {
  return PRONOUNS.find((pronoun) => pronoun === value) ?? null;
}
