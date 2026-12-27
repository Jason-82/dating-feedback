"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Field, Notice, TextInput } from "@/components/ui";
import type { TestCaseLoadBody, TestCaseLoadResponse, TestLoadedFile } from "@/lib/contracts";
import { TEST_TOOLS } from "@/lib/domain";
import { consoleApi } from "../../../../_components/console-api";
import { errorMessage } from "../../../../_components/format";
import { plural } from "../../../_components/ai/format";

const { perLoad, maxLoadBytes, maxFileChars } = TEST_TOOLS.caseFiles;

const TOO_BIG = "These files are too big to load together. Load them in smaller groups.";
const UNREADABLE = "A file couldn't be read. It may have changed since you picked it, so pick the files again.";

/**
 * Picks the test set's files and loads them. The server checks them one by one, and the answer says
 * what became of each. The picker starts afresh after a load, because a browser can't read a picked
 * file again once it has changed on disk.
 */
export function LoadCasesForm() {
  const router = useRouter();
  const [loads, setLoads] = useState(0);
  const [files, setFiles] = useState<File[]>([]);
  const [confirmMadeUp, setConfirmMadeUp] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<TestLoadedFile[]>([]);

  function pick(picked: FileList | null) {
    setFiles([...(picked ?? [])]);
    setError(null);
  }

  function emptyPicker() {
    setLoads(loads + 1);
    setFiles([]);
  }

  async function load() {
    setPending(true);
    setError(null);
    setLoaded([]);
    try {
      const body = await loadBodyOf(files);
      if (body === null) {
        setError(UNREADABLE);
        emptyPicker();
      } else if (new Blob([JSON.stringify(body)]).size > maxLoadBytes) {
        setError(TOO_BIG);
      } else {
        setLoaded((await consoleApi<TestCaseLoadResponse>("/api/staff/test/cases", { body })).files);
        emptyPicker();
        // The browser's Back button would otherwise show the pages from before the load.
        router.refresh();
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setPending(false);
    }
  }

  const tooMany = files.length > perLoad;
  return (
    <div className="flex flex-col gap-5">
      <Field
        label="Files"
        hint={`One chat per file, at most ${perLoad} at a time. The test set's are in the project's GitHub repo, in the folders under test-set. A file you load again replaces its test case, and any change made to it here; its past results stay.`}
        error={tooMany ? `That's ${files.length} files. Pick at most ${perLoad} at a time.` : null}
      >
        {({ id, describedBy, invalid }) => (
          <TextInput
            key={loads}
            id={id}
            type="file"
            accept=".json,application/json"
            multiple
            disabled={pending}
            className="file:mr-3 file:rounded-lg file:border file:border-line file:bg-surface-2 file:px-3 file:py-1 file:text-sm file:font-medium"
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            onChange={(event) => pick(event.target.files)}
          />
        )}
      </Field>

      <label className="flex min-h-11 items-start gap-3 text-sm font-medium">
        <input type="checkbox" className="mt-0.5 size-5" checked={confirmMadeUp} disabled={pending} onChange={(event) => setConfirmMadeUp(event.target.checked)} />
        These chats are made up. None of them comes from a real person.
      </label>

      <Button className="self-start" loading={pending} disabled={!confirmMadeUp || files.length === 0 || tooMany} onClick={() => void load()}>
        {files.length === 0 ? "Load" : `Load ${plural(files.length, "file")}`}
      </Button>

      <div aria-live="polite" className="flex flex-col gap-4">
        {error ? <Notice tone="error">{error}</Notice> : null}
        {loaded.length > 0 ? <LoadedFiles files={loaded} /> : null}
      </div>
    </div>
  );
}

/**
 * The request for these files, each as it is on disk, or null when one can't be read. A file too long
 * to be a chat is cut just past the limit: the server still refuses it by name, and the others go in.
 */
export async function loadBodyOf(files: readonly File[]): Promise<TestCaseLoadBody | null> {
  try {
    const sent = files.map(async (file) => ({ name: file.name, text: (await file.text()).slice(0, maxFileChars + 1) }));
    return { files: await Promise.all(sent), confirmMadeUp: true };
  } catch {
    return null;
  }
}

/** What became of each file: the refused ones first, with what to fix, then the ones that are test cases now. */
export function LoadedFiles({ files }: { files: readonly TestLoadedFile[] }) {
  const refused = files.filter((file) => file.outcome === "refused");
  const cases = files.filter((file) => file.outcome !== "refused");
  return (
    <>
      {refused.length > 0 ? (
        <Notice tone="warning" title={`${plural(refused.length, "file")} not loaded`}>
          <ul className="flex flex-col gap-3">
            {refused.map((file, index) => (
              <li key={index}>
                <p className="break-words font-medium">{file.name}</p>
                <ul className="list-disc pl-5">
                  {file.mistakes.map((mistake, position) => (
                    <li key={position} className="break-words">
                      {mistake}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {cases.length > 0 ? (
        <Notice tone="success" title={`${plural(cases.length, "chat")} loaded`}>
          <ul className="flex flex-col">
            {cases.map((file) => (
              <li key={file.name}>
                <Link href={`/staff/test/cases/${file.caseId}`} prefetch={false} className="inline-flex min-h-11 items-center font-medium underline underline-offset-4">
                  {file.title}
                </Link>
                {` · ${file.name} · ${file.outcome === "added" ? "new" : "replaced"}`}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}
    </>
  );
}
