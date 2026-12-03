import { expect } from '@playwright/test';
import { BasePage } from '@web/shared/base.page';
import { Pager } from './pager.component';

export class EventsPage extends BasePage {
  protected readonly path = './#events';

  readonly streamPill = this.page.getByText('stream connected');
  readonly pager = new Pager(this.page, 'events');

  readonly integrationFilter = this.page.getByRole('combobox', { name: /^Integration/ });
  readonly typeFilter = this.page.getByRole('combobox', { name: /^Type/ });
  readonly deliveryFilter = this.page.getByRole('combobox', { name: /^Delivery/ });
  readonly searchBox = this.page.getByLabel('Search', { exact: true });

  async expectLoaded(): Promise<void> {
    await expect(this.page.getByRole('heading', { name: 'Event log' })).toBeVisible();
  }

  /**
   * Event log rows containing `text` (type, summary, integration name or delivery). The log is paged (5 rows by
   * default) and the stack is shared, so narrow the log first with `search` or `filterIntegration`.
   */
  row(text: string) {
    return this.page.getByRole('row').filter({ hasText: text });
  }

  /** Every data row of the current page (the header row has no cells). */
  rows() {
    return this.page.getByRole('row').filter({ has: this.page.getByRole('cell') });
  }

  /** Types in the search box (repo, title, id); resets the log to page 1. */
  async search(text: string): Promise<void> {
    await this.searchBox.fill(text);
  }

  async filterIntegration(name: string): Promise<void> {
    await this.integrationFilter.selectOption({ label: name });
  }

  async filterType(type: string): Promise<void> {
    await this.typeFilter.selectOption(type);
  }

  async filterDelivery(state: 'ok' | 'rejected'): Promise<void> {
    await this.deliveryFilter.selectOption(state);
  }
}
