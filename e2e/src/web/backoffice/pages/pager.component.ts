import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';

export type PagerName = 'events' | 'orgs' | 'products';

/** The client-side pager under a back-office table (`pager-<name>-*` hooks). Hidden when the table has no items. */
export class Pager {
  readonly root: Locator;
  readonly range: Locator;
  readonly prev: Locator;
  readonly next: Locator;
  readonly position: Locator;
  readonly size: Locator;

  constructor(
    pageObj: Page,
    readonly name: PagerName,
  ) {
    const id = (part: string) => pageObj.getByTestId(`pager-${name}${part}`);
    this.root = id('');
    this.range = id('-range');
    this.prev = id('-prev');
    this.next = id('-next');
    this.position = id('-page');
    this.size = id('-size');
  }

  /** The current page number (1-based), read from the "Page N of M" text. */
  async pageNumber(): Promise<number> {
    const text = (await this.position.textContent()) ?? '';
    const match = /^Page (\d+) of \d+$/.exec(text.trim());
    if (!match) throw new Error(`unexpected pager text: ${text}`);
    return Number(match[1]);
  }

  async setSize(rows: 5 | 10 | 25 | 50): Promise<void> {
    await this.size.selectOption(String(rows));
  }

  /** True on page 1 (Previous is disabled). */
  async isOnFirstPage(): Promise<boolean> {
    return this.prev.isDisabled();
  }

  /** Clicks Next until it is disabled, so the last page shows. */
  async goToLastPage(): Promise<void> {
    while (await this.next.isEnabled()) {
      await this.next.click();
    }
  }

  /** Steps back to page 1 with Previous. */
  async goToFirstPage(): Promise<void> {
    while (await this.prev.isEnabled()) {
      await this.prev.click();
    }
  }

  /**
   * Makes the row found by `find` visible by going to page 1 and stepping through the pages. Shared stacks hold other
   * tests' data, so a row may be on any page. Fails when no page has it.
   */
  async reveal(find: Locator): Promise<void> {
    await expect(this.root).toBeVisible();
    await this.goToFirstPage();
    for (;;) {
      if ((await find.count()) > 0) return;
      if (!(await this.next.isEnabled())) break;
      await this.next.click();
    }
    await expect(find, `a row on any page of the ${this.name} table`).toBeVisible();
  }
}
