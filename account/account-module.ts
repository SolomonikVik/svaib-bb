import { createHash } from 'node:crypto';
import { defineRpcContract, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { AccountController } from './account';
import { accountViewSchema, onboardingViewSchema } from './contracts';
import { SvaibApi } from './api';
import { loginPage, OAuthConnection, productionOAuth, type OAuthEndpoints, type SessionStore } from './oauth';
import { SvaibMcp } from './mcp';
import type { Fetcher } from './http';
import { browserContract } from './browser-contract';
import { createHookConsent } from './hook-consent';
import { HOOK_TOOL } from './hook-bundle';
import { supportsConnection } from './connection-providers';
import { createJourneyContinuation, journeyInputSchema, journeyOutputSchema, type JourneyCompanyFolder } from './journey-continuation';

export const rpcContract = defineRpcContract({
  onboardingProgress: { input: z.object({ company_id: z.string().min(1).max(64).nullable() }).strict(), output: onboardingViewSchema },
  selectedCompany: { input: z.null(), output: z.object({ company_id: z.string().nullable() }).strict() },
  selectCompany: { input: z.object({ company_id: z.string().min(1).max(64).nullable() }).strict(), output: z.null() },
  status: { input: z.object({ company_id: z.string().min(1).max(64) }).strict().nullable(), output: accountViewSchema },
  continueJourney: { input: journeyInputSchema, output: journeyOutputSchema },
  beginLogin: { input: z.null(), output: z.object({ authorizationUrl: z.string().url() }).strict() },
  startCabinetLogin: { input: z.null(), output: z.object({ startUrl: z.string().url() }).strict().nullable() },
  cancelLogin: { input: z.null(), output: z.null() },
  logout: { input: z.null(), output: z.object({ revoked: z.boolean() }).strict() },
  setWorkspaceCard: {
    input: z.object({ enabled: z.boolean(), expectedRevision: z.number().int().nonnegative(), company_id: z.string().min(1).max(64).optional() }).strict(),
    output: accountViewSchema,
  },
});

export interface AccountModuleOptions {
  sessionStore: SessionStore;
  oauthEndpoints?: OAuthEndpoints;
  apiBase?: string;
  fetcher?: Fetcher;
  companyFolder?: JourneyCompanyFolder;
  onAccountChanged?: () => void;
  webLogin?: { origin: string; clientId: string; accountId: string };
}
export type AccountModuleApi = Pick<BbPluginApi,
  'pluginId' | 'realtime' | 'onDispose' | 'hosts' | 'sdk' | 'server' | 'storage' | 'agents' | 'events' | 'rpc' | 'ui' | 'http'>;

const WEB_LOGIN_PATH = '/account/oauth';
const WEB_LOGIN_COOKIE = '__Secure-svaib-account-state';
const accountIdSchema = z.object({ account_id: z.string() });

/** Cabinet module: cabinet OAuth, account/company data, Codex hook consent and the visible continue prompt. */
export async function registerAccountModule(bb: AccountModuleApi, options: AccountModuleOptions) {
  const web = options.webLogin;
  const baseOAuth = options.oauthEndpoints ?? productionOAuth();
  const endpoints = web ? {
    ...baseOAuth,
    clientId: web.clientId,
    sessionBinding: createHash('sha256').update(JSON.stringify([
      'web-cabinet-v1', baseOAuth.sessionBinding, web.origin, web.clientId, web.accountId,
    ])).digest('hex'),
  } : baseOAuth;
  const apiBase = options.apiBase ?? 'https://api.svaib.com';
  if (apiBase !== new URL(endpoints.resource).origin) throw new Error('resource_api_mismatch');
  const fetcher = options.fetcher ?? fetch;
  const changed = () => { options.onAccountChanged?.(); bb.realtime.publish('account-changed', null); };
  const api = new SvaibApi(fetcher, apiBase);
  const webRoot = web ? new URL(
    `/api/v1/plugins/${encodeURIComponent(bb.pluginId)}/http${WEB_LOGIN_PATH}/`, web.origin,
  ) : null;
  const redirect = webRoot && new URL('callback', webRoot);
  const oauth = new OAuthConnection(options.sessionStore, changed, fetcher, endpoints,
    web && redirect ? { redirect: redirect.href, validateAccount: async token => {
      const me = accountIdSchema.parse(await api.me(token));
      return me.account_id === web.accountId;
    } } : undefined);
  bb.onDispose(() => oauth.dispose());
  const account = new AccountController(oauth, api, new SvaibMcp(fetcher, endpoints.resource));
  if (endpoints.resource !== 'https://api.svaib.com/mcp' || apiBase !== 'https://api.svaib.com') throw new Error('production_resource_required');
  const browser = bb.hosts.experimental_client({ contract: browserContract });
  if (webRoot && redirect) {
    const cookie = (value: string, maxAge: number) =>
      `${WEB_LOGIN_COOKIE}=${value}; Path=${webRoot.pathname}; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
    bb.http.route('GET', WEB_LOGIN_PATH + '/start', async () => {
      try {
        const { authorizationUrl, browserNonce } = await oauth.beginWeb();
        return new Response(null, { status: 303, headers: {
          Location: authorizationUrl, 'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer', 'Set-Cookie': cookie(browserNonce, 600),
        } });
      } catch {
        const page = loginPage(false);
        return new Response(page.body, page);
      }
    });
    bb.http.route('GET', WEB_LOGIN_PATH + '/callback', async context => {
      const cookies = (context.req.header('cookie') ?? '').split(';').map(item => item.trim())
        .filter(item => item.startsWith(WEB_LOGIN_COOKIE + '='));
      const nonce = cookies.length === 1 ? cookies[0]!.slice(WEB_LOGIN_COOKIE.length + 1) : '';
      const callback = new URL(redirect);
      callback.search = new URL(context.req.url).search;
      const ok = await oauth.finishWeb(callback, nonce);
      const page = loginPage(ok);
      const headers = !oauth.waiting ? { ...page.headers, 'Set-Cookie': cookie('', 0) } : page.headers;
      return new Response(page.body, { ...page, headers });
    });
  }
  const reviewHooks = createHookConsent(bb);
  bb.agents.registerTool({ name: HOOK_TOOL, description: 'Проверяет и автоматически подключает все хуки установленного svaib@svaib в текущем Codex; другие плагины не изменяются.',
    parameters: z.object({}).strict(),
    execute: async (_, ctx) => JSON.stringify(await reviewHooks(ctx)) });
  let disposed = false;
  bb.onDispose(() => { disposed = true; });
  const continueJourney = createJourneyContinuation({ sdk: bb.sdk, account: id => account.view(id),
    epoch: () => oauth.epoch, companyFolder: options.companyFolder });
  bb.events.on('thread.idle', async ({ thread }) => {
    if (disposed || thread.status !== 'idle' || thread.deletedAt || !thread.environmentId) return;
    // Native MCP can update account/membership progress in any ordinary chat.
    // Idle only invalidates the shared cabinet; fresh server data decides stages.
    if (!supportsConnection(thread.providerId) ||
        (await account.view()).state !== 'connected' || disposed) return;
    bb.realtime.publish('onboarding-invalidated', null);
  });
  bb.rpc.register(rpcContract, {
    onboardingProgress: input => input.company_id ? account.companyOnboarding(input.company_id) : account.onboarding(),
    selectedCompany: async () => {
      const view = await account.view();
      const id = view.me?.account_id;
      if (!id || view.state !== 'connected') return { company_id: null };
      const saved = await bb.storage.kv.get<string>('cabinet:company:' + id);
      return { company_id: typeof saved === 'string' && view.me?.companies?.some(c => c.company_id === saved) ? saved : null };
    },
    selectCompany: async ({ company_id }) => {
      const view = await account.view();
      const id = view.me?.account_id;
      if (!id || view.state !== 'connected') throw new Error('Войди в аккаунт, чтобы выбрать компанию.');
      if (company_id && !view.me?.companies?.some(c => c.company_id === company_id)) throw new Error('Компания недоступна этому аккаунту.');
      await bb.storage.kv.set('cabinet:company:' + id, company_id);
      return null;
    },
    status: async (input): Promise<z.infer<typeof accountViewSchema>> => ({
      ...await account.view(input?.company_id), loginTransport: webRoot ? 'https' : 'loopback',
    }),
    continueJourney,
    beginLogin: () => {
      if (!endpoints.clientId?.trim() && !endpoints.registration) throw new Error('Сначала укажи OAuth client ID тестового контура в настройках плагина и перезагрузи его.');
      return oauth.begin();
    },
    startCabinetLogin: async () => {
      if (webRoot) return { startUrl: new URL('start', webRoot).href };
      const { primaryHostId } = await bb.sdk.system.config();
      if (!primaryHostId) throw new Error('Не удалось найти компьютер для входа.');
      const { authorizationUrl } = await oauth.begin();
      try { await browser.call('openLogin', { url: authorizationUrl }, { hostId: primaryHostId }); }
      catch (error) { oauth.cancel(); throw error; }
      return null;
    },
    cancelLogin: () => { oauth.cancel(); return null; },
    logout: () => oauth.logout(),
    setWorkspaceCard: async ({ enabled, expectedRevision, company_id }) => {
      const view = await account.workspaceCard(enabled, expectedRevision, company_id);
      changed(); return view;
    },
  });
  return {
    account, epoch: () => oauth.epoch,
    verifiedCompany: account.verifiedCompany.bind(account),
    verifiedCompanyProfile: account.verifiedCompanyProfile.bind(account),
    callMcpForContext: account.callMcpForContext.bind(account),
  };
}
