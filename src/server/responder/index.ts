/**
 * The responder side (public, per link): link resolution, consent and device sessions, the quick
 * option, close (wrong person, stop) and the safety form. Import from "@/server/responder".
 *
 * Every service here takes the raw link token and the device (its cookies and IP), counts one call
 * against the caller's budget on the link (per link and client network), and answers only about the
 * calling device: nothing returned, refused or logged describes the activity of a device on another
 * network. Devices on the caller's own network share its budget, so a 429 can reflect them (the
 * accepted residual, documented in link.ts).
 */
export {
  LINK_NOT_ACTIVE_MESSAGE,
  OWNER_PREVIEW_MESSAGE,
  RESPONDER_LIMITS,
  resolveLink,
  type LinkRecord,
  type LiveLink,
  type ResolvedLink,
} from "./link";

export {
  BROWSER_COOKIE,
  BROWSER_COOKIE_MAX_AGE_DAYS,
  browserCookie,
  clearResumeCookie,
  CONSENT_REQUIRED_MESSAGE,
  consentCookies,
  giveConsent,
  isBrowserCookieValue,
  readResponderDevice,
  readResponderDeviceFromHeaders,
  requireResponderSession,
  RESUME_COOKIE_PREFIX,
  resumeCookie,
  resumeCookieName,
  type ConsentInput,
  type ConsentOutcome,
  type ConsentResult,
  type DeviceCookies,
  type DeviceSignals,
  type ResponderDevice,
  type ResponderSessionContext,
  type ResponderSessionRow,
} from "./session";

export { formatDateLabel, getResponderState } from "./state";

export {
  claimForDevice,
  prepareInterviewStart,
  prepareInterviewTurn,
  type DeviceClaim,
  type DeviceInterviewParticipants,
  type InterviewDevice,
} from "./claim";

export { GROUPING_WINDOW_MS } from "./grouping";
export { submitQuick } from "./quick";
export { closeLink, type CloseReason } from "./close";
export { fileSafetyReport, type SafetyInput } from "./safety-form";
