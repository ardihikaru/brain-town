import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';

/**
 * The GitLab setup guide dialog (`#gl-guide`), opened by the info button of the section header, the add form, the empty
 * state or the owner page. Hooks are the data-testids of the GitLab UI spec (§8).
 */
export class GitlabGuide {
  readonly dialog: Locator;
  readonly title: Locator;
  readonly close: Locator;
  /** Only present with two or more GitLab integrations. */
  readonly picker: Locator;
  readonly need: Locator;
  readonly steps: Locator;
  readonly trouble: Locator;
  readonly addButton: Locator;
  readonly placeholder: Locator;
  readonly url: Locator;
  readonly urlCopy: Locator;
  readonly secret: Locator;
  readonly showSecret: Locator;
  readonly copySecret: Locator;
  readonly secret503: Locator;
  readonly doc: Locator;
  readonly docMissing: Locator;

  /** The openers. */
  readonly openHeader: Locator;
  readonly openForm: Locator;
  readonly openEmpty: Locator;
  readonly openOwner: Locator;

  constructor(private readonly page: Page) {
    const id = (name: string) => page.getByTestId(`gl-guide-${name}`);
    this.dialog = page.getByTestId('gl-guide');
    this.title = id('title');
    this.close = id('close');
    this.picker = id('int');
    this.need = id('need');
    this.steps = id('steps');
    this.trouble = id('trouble');
    this.addButton = id('add');
    this.placeholder = id('placeholder');
    this.url = id('url');
    this.urlCopy = id('url-copy');
    this.secret = id('sec');
    this.showSecret = id('sec-show');
    this.copySecret = id('sec-copy');
    this.secret503 = id('sec-503');
    this.doc = id('doc');
    this.docMissing = id('doc-missing');
    this.openHeader = id('open');
    this.openForm = id('open-form');
    this.openEmpty = id('open-empty');
    this.openOwner = id('open-owner');
  }

  /** The steps of the guide, one list item each. */
  get stepItems(): Locator {
    return this.steps.getByRole('listitem');
  }

  /** One step by its 1-based number; step texts overlap ("Push events" is in steps 5 and 7), so position is the stable key. */
  step(number: number): Locator {
    return this.stepItems.nth(number - 1);
  }

  async expectOpen(): Promise<void> {
    await expect(this.dialog).toBeVisible();
    await expect(this.title).toHaveText('Connect GitLab');
  }

  /** Picks one integration in the picker by the org its option shows (the picker lists every GitLab integration). */
  async choose(org: string): Promise<void> {
    const value = await this.picker.locator('option', { hasText: org }).getAttribute('value');
    expect(value, `an option for ${org}`).toBeTruthy();
    await this.picker.selectOption(value);
  }

  /**
   * Shows the values of one integration. With two or more GitLab integrations (parallel tests create them) the guide
   * has a picker and starts on another one, so it is switched to `org`; with one there is no picker and nothing to do.
   */
  async showIntegration(org: string): Promise<void> {
    await this.expectOpen();
    if (await this.picker.isVisible()) await this.choose(org);
  }

  /** Presses Tab `times` times and asserts focus is inside the dialog after each press (the dialog traps focus). */
  async expectTabTrapped(times: number): Promise<void> {
    for (let i = 0; i < times; i++) {
      await this.page.keyboard.press(i % 2 === 0 ? 'Tab' : 'Shift+Tab');
      await expect(this.dialog.locator(':focus')).toHaveCount(1);
    }
    for (let i = 0; i < times; i++) {
      await this.page.keyboard.press('Tab');
      await expect(this.dialog.locator(':focus')).toHaveCount(1);
    }
  }

  async closeWithEscape(): Promise<void> {
    await this.page.keyboard.press('Escape');
    await expect(this.dialog).toBeHidden();
  }

  /** What the clipboard holds now (the test grants clipboard-read first). */
  async clipboardText(): Promise<string> {
    return this.page.evaluate(() => navigator.clipboard.readText());
  }
}
