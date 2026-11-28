import { buttonClasses, Card, PageShell } from "@/components/ui";
import { PRONOUNS, type Pronoun } from "@/lib/domain";
import { FIRST_NAME_MAX_CHARS } from "@/server/account/profile";
import { requirePageRequester } from "../../_lib/session";
import { DeleteAccount, SignOut } from "./_components/AccountActions";
import { ProfileForm } from "./_components/ProfileForm";

/** Account settings: details responders see, the time zone, export, sign-out and deletion. */
export default async function SettingsPage() {
  const user = await requirePageRequester();
  return (
    <PageShell title="Settings">
      <div className="flex flex-col gap-4">
        <ProfileForm
          email={user.email}
          firstName={user.firstName ?? ""}
          pronoun={isPronoun(user.pronoun) ? user.pronoun : null}
          timeZone={user.timeZone}
          zones={timeZones()}
          firstNameMax={FIRST_NAME_MAX_CHARS}
        />
        <Card className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold">Your data</h2>
          <p className="text-sm text-muted">
            A copy of your account, your date log with each link&apos;s status, and your reports, as a JSON file. It never
            includes anyone&apos;s answers.
          </p>
          {/* A plain link, not next/link: it downloads a file from the API rather than opening a page. */}
          <a href="/api/account/export" download className={buttonClasses({ variant: "secondary", className: "self-start" })}>
            Download my data
          </a>
        </Card>
        <SignOut />
        <DeleteAccount />
      </div>
    </PageShell>
  );
}

function isPronoun(value: string | null): value is Pronoun {
  return value !== null && (PRONOUNS as readonly string[]).includes(value);
}

/** Every IANA zone this server knows, for the time zone picker. */
function timeZones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return ["UTC"];
  }
}
