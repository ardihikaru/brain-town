import type { Locator, Page } from '@playwright/test';

/**
 * Base for every page object.
 *
 * Rules:
 * - One class per page/screen: src/web/<app>/pages/<name>.page.ts
 * - Expose locators as readonly fields and user intentions as methods (`login()`, `createProduct()`),
 *   never low-level steps (`clickButton3()`).
 * - Locator priority: getByRole > getByLabel > getByPlaceholder > getByText > getByTestId. No XPath, no CSS chains.
 * - Only "is this page ready?" assertions live here (`expectLoaded`); business assertions belong in specs.
 */
export abstract class BasePage {
  /** Path relative to the app's baseURL (configured per Playwright project). */
  protected abstract readonly path: string;

  constructor(protected readonly page: Page) {}

  async goto(): Promise<void> {
    await this.page.goto(this.path);
    await this.expectLoaded();
  }

  /**
   * Clicks `trigger` while answering the native confirm()/alert() it opens, and returns the dialog message.
   * The handler is registered before the click, so the dialog is never left unanswered.
   */
  protected async clickAnswering(trigger: Locator, answer: 'accept' | 'dismiss'): Promise<string> {
    const message = new Promise<string>((resolve) => {
      this.page.once('dialog', (dialog) => {
        resolve(dialog.message());
        void (answer === 'accept' ? dialog.accept() : dialog.dismiss());
      });
    });
    await trigger.click();
    return message;
  }

  abstract expectLoaded(): Promise<void>;
}
