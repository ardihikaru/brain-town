import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';

/**
 * The "Code hosting" section of Integrations: a GitHub group and a GitLab group, the Add buttons and the GitLab add
 * form (`#gl-create`). Hooks are the data-testids of the GitLab UI spec (§8). Cards are the shared `owner-card-<id>`
 * of IntegrationsPage.
 */
export class CodeHosting {
  readonly section: Locator;
  readonly githubGroup: Locator;
  readonly gitlabGroup: Locator;
  readonly githubEmpty: Locator;
  readonly gitlabEmpty: Locator;
  readonly addGithub: Locator;
  readonly addGitlab: Locator;

  /** The GitLab add form and its parts. */
  readonly createOpen: Locator;
  readonly createForm: Locator;
  readonly ownerName: Locator;
  readonly ownerError: Locator;
  readonly submit: Locator;
  readonly cancel: Locator;

  constructor(private readonly page: Page) {
    this.section = page.getByTestId('igroup-code');
    this.githubGroup = page.getByTestId('igroup-github');
    this.gitlabGroup = page.getByTestId('igroup-gitlab');
    this.githubEmpty = page.getByTestId('code-empty-github');
    this.gitlabEmpty = page.getByTestId('code-empty-gitlab');
    this.addGithub = page.getByTestId('code-add-github');
    this.addGitlab = page.getByTestId('code-add-gitlab');
    this.createOpen = page.getByTestId('gl-create-open');
    this.createForm = page.getByTestId('gl-create-form');
    this.ownerName = page.getByTestId('gl-owner-name');
    this.ownerError = page.getByTestId('gl-owner-error');
    this.submit = page.getByTestId('gl-create-submit');
    this.cancel = page.getByTestId('gl-create-cancel');
  }

  async open(): Promise<void> {
    await this.page.goto('./#integrations');
    await expect(this.section).toBeVisible();
  }

  /**
   * Opens Integrations while the integration list answers without any GitLab integration, so the empty state can be
   * asserted on a stack shared with parallel tests. The list is the real response, minus its gitlab entries.
   */
  async openWithoutGitlab(): Promise<void> {
    await this.page.route(
      (url) => url.pathname === '/api/admin/integrations',
      async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const response = await route.fetch();
        const list: unknown = await response.json();
        const kept = Array.isArray(list) ? list.filter((i) => (i as { kind?: string }).kind !== 'gitlab') : list;
        return route.fulfill({ response, json: kept });
      },
    );
    await this.open();
  }

  /** The owner card of one GitLab integration, inside the GitLab group. */
  card(id: string): Locator {
    return this.gitlabGroup.getByTestId(`owner-card-${id}`);
  }

  async chooseOwnerType(type: 'organization' | 'user'): Promise<void> {
    await this.page.getByTestId(`gl-owner-type-${type}`).check();
  }

  /** Esc inside the form closes it and returns focus to the add button. */
  async closeWithEscape(): Promise<void> {
    await this.page.keyboard.press('Escape');
    await expect(this.createForm).toBeHidden();
  }

  /** Opens the form from the add row, picks the owner type (when given), types the owner and submits. */
  async create(type: 'organization' | 'user' | null, owner: string): Promise<void> {
    await this.createOpen.click();
    if (type) await this.chooseOwnerType(type);
    await this.ownerName.fill(owner);
    await this.submit.click();
  }
}
