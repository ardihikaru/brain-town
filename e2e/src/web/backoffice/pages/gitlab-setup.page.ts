import { expect } from '@playwright/test';
import { BasePage } from '@web/shared/base.page';

export type GitlabEventSlug = 'push' | 'tag-push' | 'note' | 'issue' | 'merge-request' | 'pipeline';

/**
 * Setup page of a GitLab integration (#setup-<id>): the Payload URL and secret token, the ticks of the six hook events
 * and the "GitLab address + project" link to the webhooks page. Hooks are the data-testids of the GitLab UI spec (§8).
 */
export class GitlabSetupPage extends BasePage {
  protected readonly path = './#integrations';

  readonly url = this.page.getByTestId('su-url');
  /** The secret input: empty until Show or Copy. */
  readonly secret = this.page.getByTestId('su-sec');
  readonly showSecret = this.page.getByTestId('su-sec-show');
  readonly copySecret = this.page.getByTestId('su-sec-copy');
  readonly doc = this.page.getByTestId('su-gl-doc');

  readonly events = this.page.getByTestId('gl-events');
  readonly base = this.page.getByTestId('gl-base');
  readonly baseError = this.page.getByTestId('gl-base-error');
  readonly project = this.page.getByTestId('gl-project');
  readonly openHooks = this.page.getByTestId('gl-open-hooks');
  readonly hooksWrap = this.page.getByTestId('gl-open-hooks-wrap');

  async expectLoaded(): Promise<void> {
    await expect(this.page.getByRole('heading', { name: 'Set it up' })).toBeVisible();
  }

  async open(id: string): Promise<void> {
    await this.page.goto(`./#setup-${id}`);
    await this.expectLoaded();
  }

  /** One event tick; `data-state` is `seen` or `waiting`. */
  event(slug: GitlabEventSlug) {
    return this.page.getByTestId(`gl-ev-${slug}`);
  }

  /** Types the GitLab address and the project; the link is validated after a short debounce. */
  async fillLink(base: string, project: string): Promise<void> {
    await this.base.fill(base);
    await this.project.fill(project);
  }

  /** The only thing the page keeps in localStorage, as `{key: value}` for the keys that start with `bt.`. */
  async stored(): Promise<Record<string, string>> {
    return this.page.evaluate(() => {
      const out: Record<string, string> = {};
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith('bt.')) out[key] = localStorage.getItem(key) ?? '';
      }
      return out;
    });
  }

  async clipboardText(): Promise<string> {
    return this.page.evaluate(() => navigator.clipboard.readText());
  }
}
