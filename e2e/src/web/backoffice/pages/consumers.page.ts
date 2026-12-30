import { expect } from '@playwright/test';
import { BasePage } from '@web/shared/base.page';

/** The consumers page (`#consumers`): the table of machine readers and the one edit form above it. */
export class ConsumersPage extends BasePage {
  protected readonly path = './#consumers';

  async expectLoaded(): Promise<void> {
    await expect(this.page.getByRole('heading', { name: 'Consumers', exact: true })).toBeVisible();
  }

  /** The edit form; hidden until a row's Edit is pressed. */
  readonly editForm = this.page.getByTestId('cs-edit');
  readonly nameInput = this.page.getByTestId('cs-ed-name');
  readonly reposInput = this.page.getByTestId('cs-ed-repos');
  readonly warning = this.editForm.getByRole('status');
  private readonly saveButton = this.page.getByTestId('cs-ed-save');
  private readonly cancelButton = this.page.getByTestId('cs-ed-cancel');

  /** The "Consumer saved" toast (the form's own warning line is also a status, hence the filter). */
  readonly savedToast = this.page.getByRole('status').filter({ hasText: 'Consumer saved' });

  editButton(id: string) {
    return this.page.getByTestId(`cs-edit-${id}`);
  }

  /** The table row of one consumer. */
  row(id: string) {
    return this.page.getByRole('row').filter({ has: this.editButton(id) });
  }

  /** A field's inline error, by its text. */
  fieldError(text: string) {
    return this.editForm.getByText(text);
  }

  async edit(id: string): Promise<void> {
    await this.editButton(id).click();
  }

  async save(): Promise<void> {
    await this.saveButton.click();
  }

  /** Saves a change that asks first (it widens access); returns the confirm's message. */
  async saveAnswering(answer: 'accept' | 'dismiss'): Promise<string> {
    return this.clickAnswering(this.saveButton, answer);
  }

  /** Cancels a changed form, answers the discard confirm and returns its message. */
  async cancelAnswering(answer: 'accept' | 'dismiss'): Promise<string> {
    return this.clickAnswering(this.cancelButton, answer);
  }

  /** Counts the PATCH /api/admin/consumers requests the page sends from now on. */
  trackUpdateRequests(): { count: () => number } {
    let n = 0;
    this.page.on('request', (r) => {
      if (r.method() === 'PATCH' && r.url().includes('/api/admin/consumers/')) n += 1;
    });
    return { count: () => n };
  }
}
