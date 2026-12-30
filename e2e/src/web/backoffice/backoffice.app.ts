import type { Page } from '@playwright/test';
import { CodeHosting } from './pages/code-hosting.component';
import { ConsumersPage } from './pages/consumers.page';
import { DashboardPage } from './pages/dashboard.page';
import { EventsPage } from './pages/events.page';
import { GithubSetupPage } from './pages/github-setup.page';
import { GitlabGuide } from './pages/gitlab-guide.component';
import { GitlabSetupPage } from './pages/gitlab-setup.page';
import { IntegrationsPage } from './pages/integrations.page';
import { OwnerPage } from './pages/owner.page';
import { ProductsPage } from './pages/products.page';
import { LoginPage } from './pages/login.page';
import { SettingsPage } from './pages/settings.page';
import { SetupPage } from './pages/setup.page';

/** Exposed to tests as the `backoffice` fixture. */
export class BackofficeApp {
  readonly login: LoginPage;
  readonly dashboard: DashboardPage;
  readonly integrations: IntegrationsPage;
  readonly setup: SetupPage;
  readonly events: EventsPage;
  readonly githubSetup: GithubSetupPage;
  readonly gitlabSetup: GitlabSetupPage;
  readonly gitlabGuide: GitlabGuide;
  readonly codeHosting: CodeHosting;
  readonly owner: OwnerPage;
  readonly products: ProductsPage;
  readonly settings: SettingsPage;
  readonly consumers: ConsumersPage;

  constructor(readonly page: Page) {
    this.login = new LoginPage(page);
    this.dashboard = new DashboardPage(page);
    this.integrations = new IntegrationsPage(page);
    this.setup = new SetupPage(page);
    this.events = new EventsPage(page);
    this.githubSetup = new GithubSetupPage(page);
    this.gitlabSetup = new GitlabSetupPage(page);
    this.gitlabGuide = new GitlabGuide(page);
    this.codeHosting = new CodeHosting(page);
    this.owner = new OwnerPage(page);
    this.products = new ProductsPage(page);
    this.settings = new SettingsPage(page);
    this.consumers = new ConsumersPage(page);
  }
}
