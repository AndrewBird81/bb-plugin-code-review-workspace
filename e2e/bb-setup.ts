import type { Page } from "playwright";

/**
 * A fresh test BB opens on its first-run setup, which covers the page: whenever it shows, Skip setup goes past it.
 * Playwright runs the handler only while the screen is there, so a BB that's set up already is untouched.
 */
export async function skipBbSetup(page: Page) {
  await page.addLocatorHandler(page.getByRole("button", { name: "Skip setup", exact: true }), async (skip) => { await skip.click(); }, { noWaitAfter: true });
}
