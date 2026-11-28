import { Card, LinkButton } from "@/components/ui";
import { getAppContext } from "@/server/context";
import { redirectIfSignedIn } from "./_lib/session";

const HOW_IT_WORKS = [
  "You ask for a second date yourself, the normal way. The app never asks for you.",
  "Log each date and how it went. After a no, a week with no reply, or when they end it, you get an anonymous feedback link to send once.",
  "They tap a few options, or chat with an AI for about 3 minutes. Answering is anonymous and needs no account.",
  "Once at least 3 people have answered, you get a monthly report of the themes at least 2 of them raised.",
];

const PRIVACY_PROMISES = [
  "You never see anyone's words, only themes that two or more people raised.",
  "You can't tell whether a particular person opened your link or answered.",
  "We don't collect the name, number, email or location of anyone who answers.",
  "Your dates and reports are yours alone. No profiles, no search, no ratings anyone else can see.",
  "No ads, no selling data, and no training AI models on what people tell us.",
];

/** The public landing page. Signed-in requesters go straight into the app. */
export default async function Home() {
  await redirectIfSignedIn();
  const { config } = await getAppContext();

  return (
    <main className="mx-auto w-full max-w-md flex-1 px-4 pb-16 pt-10">
      <p className="text-sm font-semibold tracking-tight">{config.appName}</p>
      <h1 className="mt-6 text-3xl font-semibold tracking-tight">Honest feedback from the dates that didn&apos;t go further.</h1>
      <p className="mt-3 text-muted">
        People rarely say why. Here, the people you dated can tell you anonymously, and you see only what several of them
        have in common.
      </p>
      <LinkButton href="/login" size="lg" full className="mt-8">
        Get started
      </LinkButton>
      <p className="mt-2 text-center text-sm text-muted">Sign in or create an account with your email.</p>

      <section aria-labelledby="how-heading" className="mt-12">
        <h2 id="how-heading" className="text-lg font-semibold">
          How it works
        </h2>
        <ol className="mt-4 flex flex-col gap-4">
          {HOW_IT_WORKS.map((step, index) => (
            <li key={step} className="flex gap-3">
              <span
                aria-hidden
                className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-sm font-semibold"
              >
                {index + 1}
              </span>
              <span>{step}</span>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="privacy-heading" className="mt-12">
        <Card>
          <h2 id="privacy-heading" className="text-lg font-semibold">
            Our privacy promises
          </h2>
          <ul className="mt-4 flex flex-col gap-3">
            {PRIVACY_PROMISES.map((promise) => (
              <li key={promise} className="flex gap-3">
                <span aria-hidden className="mt-2 size-1.5 shrink-0 rounded-full bg-positive" />
                <span>{promise}</span>
              </li>
            ))}
          </ul>
        </Card>
      </section>

      <p className="mt-8 text-sm text-muted">For adults only: everyone confirms they&apos;re 18 or older.</p>
    </main>
  );
}
