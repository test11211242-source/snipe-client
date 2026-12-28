// Compile-time channel. The value comes only from scripts/build-test-channel.mjs;
// release:verify-inputs stops a release build that has it.
declare const __CR_TOOLS_TEST_UPDATES_ORIGIN__: string | undefined

const testUpdatesOrigin =
  typeof __CR_TOOLS_TEST_UPDATES_ORIGIN__ === 'undefined'
    ? undefined
    : __CR_TOOLS_TEST_UPDATES_ORIGIN__

/** The updates origin of a test-channel build; undefined in every release build. */
export const TEST_UPDATES_ORIGIN = testUpdatesOrigin
// Another name and id: a test build installs beside the real program with its own data.
export const APP_NAME =
  testUpdatesOrigin === undefined ? 'CR Tools V2' : 'CR Tools V2 Test'
export const APP_ID =
  testUpdatesOrigin === undefined ? 'com.snipe.client.v2' : 'com.snipe.client.v2.test'
