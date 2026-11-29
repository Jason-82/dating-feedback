/**
 * Only the test environment's build has the panel (pageExtensions in next.config.ts). Should a
 * request still reach it outside the test environment (a build whose run time says otherwise), it
 * gets the app's own 404, not the console's "Not found" (which would show the route is there).
 */
export { default } from "../../not-found";
