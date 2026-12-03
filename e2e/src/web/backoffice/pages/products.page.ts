import type { Locator } from '@playwright/test';
import { expect } from '@playwright/test';
import { BasePage } from '@web/shared/base.page';
import { Pager } from './pager.component';

/** Products and visibility (#products): the orgs table and the products table, each with its own pager. */
export class ProductsPage extends BasePage {
  protected readonly path = './#products';

  readonly orgsPager = new Pager(this.page, 'orgs');
  readonly productsPager = new Pager(this.page, 'products');

  async expectLoaded(): Promise<void> {
    await expect(this.page.getByRole('heading', { name: 'Products and visibility', exact: true })).toBeVisible();
  }

  /** Data rows currently shown in the orgs table (the first table of the page). */
  orgRows(): Locator {
    return this.page
      .getByRole('table')
      .nth(0)
      .getByRole('row')
      .filter({ has: this.page.getByRole('cell') });
  }

  /** Data rows currently shown in the products table (the second table of the page). */
  productRows(): Locator {
    return this.page
      .getByRole('table')
      .nth(1)
      .getByRole('row')
      .filter({ has: this.page.getByRole('cell') });
  }

  orgRow(key: string): Locator {
    return this.orgRows().filter({ has: this.page.getByLabel(`Alias in town for ${key}`, { exact: true }) });
  }

  productRow(key: string): Locator {
    return this.productRows().filter({ has: this.page.getByLabel(`Public name for ${key}`, { exact: true }) });
  }

  /** Steps through the orgs pager until the org's row shows, and returns it. */
  async findOrg(key: string): Promise<Locator> {
    await this.orgsPager.reveal(this.orgRow(key));
    return this.orgRow(key);
  }

  /** Steps through the products pager until the product's row shows, and returns it. */
  async findProduct(key: string): Promise<Locator> {
    await this.productsPager.reveal(this.productRow(key));
    return this.productRow(key);
  }

  /** Returns the first of `keys` whose org row is not on page 1 of the orgs table (steps the pager to find it). */
  async findOrgBeyondFirstPage(keys: string[]): Promise<string> {
    for (const key of keys) {
      await this.findOrg(key);
      if (!(await this.orgsPager.isOnFirstPage())) return key;
    }
    throw new Error('every org is on page 1; the table has fewer than 6 rows');
  }

  /** Returns the first of `keys` whose product row is not on page 1 of the products table. */
  async findProductBeyondFirstPage(keys: string[]): Promise<string> {
    for (const key of keys) {
      await this.findProduct(key);
      if (!(await this.productsPager.isOnFirstPage())) return key;
    }
    throw new Error('every product is on page 1; the table has fewer than 6 rows');
  }

  /** Types an alias into the org row's field and presses Enter, which saves. */
  async setOrgAlias(key: string, alias: string): Promise<void> {
    const field = this.orgRow(key).getByLabel(`Alias in town for ${key}`, { exact: true });
    await field.fill(alias);
    await field.press('Enter');
  }

  /** Sets the product's visibility with the Public / Hidden switch in its row. */
  async setProductVisibility(key: string, state: 'public' | 'hidden'): Promise<void> {
    await this.productRow(key)
      .getByRole('button', { name: state === 'public' ? 'Public' : 'Hidden', exact: true })
      .click();
  }

  productAlias(key: string): Locator {
    return this.productRow(key).getByLabel(`Public name for ${key}`, { exact: true });
  }
}
