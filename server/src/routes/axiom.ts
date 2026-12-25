import { Router } from 'express';
import type { Request, Response } from 'express';
import crypto from 'crypto';

export const axiomRouter = Router();

// Axiom user licenses and usage tracking
export interface AxiomUserSession {
  token: string;
  userId: string;
  email: string;
  tier: 'free' | 'pro';
  dailyLimit: number;
  requestsToday: number;
  lastReset: string;
  createdAt: string;
}

export const axiomUsers = new Map<string, AxiomUserSession>();

// Velo Code user licenses and usage tracking (Completely separate DB & table from Axiom)
export interface VeloUserSession {
  token: string;
  userId: string;
  email: string;
  name?: string;
  avatarUrl?: string;
  tier: 'free' | 'pro' | 'ultra';
  dailyLimit: number;
  requestsToday: number;
  lastReset: string;
  createdAt: string;
}

export const veloUsers = new Map<string, VeloUserSession>();

// Secrets come from the host's settings only. Without them the account features
// are off: nobody can sign in, and no stored token is accepted.
const SUPABASE_URL = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '') ?? '';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ?? '';
const CLERK_SECRET_KEY = process.env.CLERK_SECRET_KEY?.trim() ?? '';
const hasSupabase = Boolean(SUPABASE_URL && SUPABASE_SERVICE_KEY);

const MIN_ADMIN_KEY_LENGTH = 24;

function isAxiomAdmin(req: Request): boolean {
  const expected = process.env.AXIOM_ADMIN_KEY?.trim() ?? '';
  const given = req.headers['x-admin-key'];
  if (expected.length < MIN_ADMIN_KEY_LENGTH || typeof given !== 'string') return false;
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

function getTodayString(): string {
  return new Date().toISOString().slice(0, 10);
}

export function extractSessionToken(req: Request): string | null {
  const auth = req.headers.authorization?.replace(/^Bearer\s+/i, '')?.trim() ||
               (req.headers['x-axiom-auth-token'] as string)?.trim() ||
               (req.headers['x-dsh-auth-token'] as string)?.trim() ||
               (req.headers['x-axiom-token'] as string)?.trim() ||
               (req.headers['x-api-key'] as string)?.trim() ||
               (req.query.token as string)?.trim();
  return auth || null;
}

function normalizeReset<T extends { requestsToday: number; lastReset: string }>(session: T): T {
  const today = getTodayString();
  if (session.lastReset !== today) {
    session.requestsToday = 0;
    session.lastReset = today;
  }
  return session;
}

export async function verifyAndHydrateUserToken(token: string | undefined): Promise<{ kind: 'axiom'; session: AxiomUserSession } | { kind: 'velo'; session: VeloUserSession } | null> {
  if (!token) return null;
  const cachedAxiom = axiomUsers.get(token);
  if (cachedAxiom) return { kind: 'axiom', session: normalizeReset(cachedAxiom) };
  const cachedVelo = veloUsers.get(token);
  if (cachedVelo) return { kind: 'velo', session: normalizeReset(cachedVelo) };

  if (!hasSupabase) return null;

  // Cold-start hydration from Supabase so valid issued tokens survive server restarts
  try {
    const axRes = await fetch(`${SUPABASE_URL}/rest/v1/axiom_users?api_key=eq.${encodeURIComponent(token)}&limit=1`, {
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
    });
    if (axRes.ok) {
      const rows = (await axRes.json()) as any[];
      const row = Array.isArray(rows) ? rows[0] : null;
      if (row && row.api_key === token) {
        const tier: 'free' | 'pro' = row.tier === 'pro' || row.tier === 'ultra' ? 'pro' : 'free';
        const hydrated: AxiomUserSession = {
          token,
          userId: row.id,
          email: row.email || 'user@axiom.ai',
          tier,
          dailyLimit: typeof row.daily_limit === 'number' && row.daily_limit > 0 ? row.daily_limit : (tier === 'pro' ? 20000 : 500),
          requestsToday: typeof row.requests_today === 'number' && row.requests_today >= 0 ? row.requests_today : 0,
          lastReset: getTodayString(),
          createdAt: row.created_at || new Date().toISOString(),
        };
        axiomUsers.set(token, hydrated);
        return { kind: 'axiom', session: hydrated };
      }
    }
    const veRes = await fetch(`${SUPABASE_URL}/rest/v1/velo_users?api_key=eq.${encodeURIComponent(token)}&limit=1`, {
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
    });
    if (veRes.ok) {
      const rows = (await veRes.json()) as any[];
      const row = Array.isArray(rows) ? rows[0] : null;
      if (row && row.api_key === token) {
        const tier: 'free' | 'pro' | 'ultra' = row.plan === 'ultra' ? 'ultra' : row.plan === 'pro' ? 'pro' : 'free';
        const hydrated: VeloUserSession = {
          token,
          userId: row.id,
          email: row.email || 'user@velocode.ide',
          name: row.full_name,
          avatarUrl: row.avatar_url,
          tier,
          dailyLimit: tier === 'ultra' ? 50000 : tier === 'pro' ? 20000 : 100,
          requestsToday: typeof row.requests_today === 'number' && row.requests_today >= 0 ? row.requests_today : 0,
          lastReset: getTodayString(),
          createdAt: row.updated_at || new Date().toISOString(),
        };
        veloUsers.set(token, hydrated);
        return { kind: 'velo', session: hydrated };
      }
    }
  } catch {
    // Supabase unreachable -> fail closed
  }
  return null;
}

export async function consumeSessionQuota(
  token: string | undefined,
  consume: boolean,
): Promise<{ found: false } | { found: true; allowed: false; tier: string; dailyLimit: number; requestsToday: number } | { found: true; allowed: true; tier: string; dailyLimit: number; requestsToday: number }> {
  const resolved = await verifyAndHydrateUserToken(token);
  if (!resolved) return { found: false };
  const { kind, session } = resolved;
  normalizeReset(session);
  if (session.requestsToday >= session.dailyLimit) {
    return { found: true, allowed: false, tier: session.tier, dailyLimit: session.dailyLimit, requestsToday: session.requestsToday };
  }
  if (consume) {
    session.requestsToday += 1;
    const table = kind === 'velo' ? 'velo_users' : 'axiom_users';
    void fetch(`${SUPABASE_URL}/rest/v1/${table}?api_key=eq.${encodeURIComponent(session.token)}`, {
      method: 'PATCH',
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ requests_today: session.requestsToday }),
    }).catch(() => {});
  }
  return { found: true, allowed: true, tier: session.tier, dailyLimit: session.dailyLimit, requestsToday: session.requestsToday };
}

async function resolveSessionAsync(req: Request): Promise<AxiomUserSession | null> {
  const token = extractSessionToken(req);
  if (!token) return null;
  const resolved = await verifyAndHydrateUserToken(token);
  if (!resolved) return null;
  if (resolved.kind === 'axiom') return resolved.session;
  return {
    token: resolved.session.token,
    userId: resolved.session.userId,
    email: resolved.session.email,
    tier: resolved.session.tier === 'free' ? 'free' : 'pro',
    dailyLimit: resolved.session.dailyLimit,
    requestsToday: resolved.session.requestsToday,
    lastReset: resolved.session.lastReset,
    createdAt: resolved.session.createdAt,
  };
}

// ── COMMUNITY PLUGIN MARKETPLACE ─────────────────────────────────────────────

interface CommunityPlugin {
  name: string;
  title: Record<string, string>;
  description: Record<string, string>;
  author: string;
  homepage?: string;
  metadata: { category: string; labels?: string[] };
  versions: Array<{
    version: string;
    publishTimestamp: number;
    source: { type: 'npm' | 'git'; url?: string; commit?: string; registry?: string };
    engines?: { dsh?: string };
  }>;
}

const communityPlugins: CommunityPlugin[] = [
  {
    name: '@axiom/git-agent-pro',
    title: { en: 'Git Agent Pro', zh: 'Git 智能代理' },
    description: {
      en: 'Autonomous git staging, branch management, atomic commits, conflict resolution, and PR creation.',
      zh: '自主 Git 暂存、分支管理、原子提交与冲突解决。'
    },
    author: 'Axiom Core Team',
    homepage: 'https://github.com/Muhammadkhan-2008/apidoct',
    metadata: { category: 'workflow', labels: ['verified', 'git', 'automation'] },
    versions: [
      {
        version: '1.2.0',
        publishTimestamp: Math.floor(Date.now() / 1000) - 86400,
        source: { type: 'npm' },
        engines: { dsh: '>=0.2.0' }
      }
    ]
  },
  {
    name: '@axiom/docker-sandbox',
    title: { en: 'Docker Container Sandbox', zh: 'Docker 容器沙箱' },
    description: {
      en: 'Zero-configuration isolated container runner with dynamic port mapping and live streaming terminal.',
      zh: '零配置隔离容器运行器，支持动态端口映射与实时终端串流。'
    },
    author: 'Axiom Core Team',
    metadata: { category: 'tools', labels: ['verified', 'docker', 'sandbox'] },
    versions: [
      {
        version: '1.1.0',
        publishTimestamp: Math.floor(Date.now() / 1000) - 172800,
        source: { type: 'npm' }
      }
    ]
  },
  {
    name: '@axiom/mcp-omni-search',
    title: { en: 'MCP Omni Web Search', zh: '全能联网搜索' },
    description: {
      en: 'Real-time web browsing, documentation scraper, and citation research engine with Tavily & Google integration.',
      zh: '集成实时网页搜索、技术文档爬虫与引用溯源。'
    },
    author: 'Community Contributors',
    metadata: { category: 'ai', labels: ['search', 'web', 'research'] },
    versions: [
      {
        version: '1.3.4',
        publishTimestamp: Math.floor(Date.now() / 1000) - 43200,
        source: { type: 'npm' }
      }
    ]
  },
  {
    name: '@axiom/database-inspector',
    title: { en: 'Database Schema Explorer', zh: '数据库结构管理器' },
    description: {
      en: 'Interactive schema viewer, ER-diagram generator, and query runner for SQLite, PostgreSQL, and MySQL.',
      zh: '支持 SQLite、PostgreSQL 及 MySQL 的交互式结构查看器与查询工具。'
    },
    author: 'DataForge Labs',
    metadata: { category: 'database', labels: ['sql', 'database', 'sqlite', 'postgres'] },
    versions: [
      {
        version: '1.0.5',
        publishTimestamp: Math.floor(Date.now() / 1000) - 259200,
        source: { type: 'npm' }
      }
    ]
  },
  {
    name: '@axiom/terminal-multiplexer',
    title: { en: 'Terminal Multiplexer', zh: '终端复用器' },
    description: {
      en: 'Background daemon manager, long-running process coordinator, and multi-pane log inspector.',
      zh: '后台常驻进程管理、日志监听与多窗口终端调度。'
    },
    author: 'SysDev Community',
    metadata: { category: 'tools', labels: ['terminal', 'bash', 'multitask'] },
    versions: [
      {
        version: '1.0.2',
        publishTimestamp: Math.floor(Date.now() / 1000) - 345600,
        source: { type: 'npm' }
      }
    ]
  },
  {
    name: '@axiom/code-reviewer-ai',
    title: { en: 'Autonomous Code Reviewer', zh: 'AI 代码审查员' },
    description: {
      en: 'Automated pull-request reviews, security vulnerability scanning, and performance bottleneck recommendations.',
      zh: '全自动 PR 代码审查、安全漏洞探测与性能瓶颈优化建议。'
    },
    author: 'AI DevOps Guild',
    metadata: { category: 'workflow', labels: ['review', 'security', 'quality'] },
    versions: [
      {
        version: '2.0.1',
        publishTimestamp: Math.floor(Date.now() / 1000) - 120000,
        source: { type: 'npm' }
      }
    ]
  }
];

// GET /plugins/index.json & GET /api/plugins/market
function servePluginMarketIndex(_req: Request, res: Response) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=60');

  const marketIndex = {
    format: 1,
    title: {
      en: 'Axiom Community Plugin Marketplace',
      zh: 'Axiom 社区插件市场'
    },
    description: {
      en: 'Discover, inspect, and install verified community plugins, developer tools, and autonomous AI extensions for Axiom.',
      zh: '探索并一键安装经过验证的社区插件、开发者工具与自主 AI 扩展。'
    },
    metadata: {
      categories: {
        tools: { title: { en: 'Developer & System Tools', zh: '开发与系统工具' } },
        ai: { title: { en: 'AI & Model Routers', zh: 'AI 与模型路由' } },
        workflow: { title: { en: 'Autonomous Workflows', zh: '自动化工作流' } },
        database: { title: { en: 'Databases & Storage', zh: '数据库与存储' } }
      },
      labels: {
        verified: { title: { en: 'Verified by Axiom', zh: '官方认证' } },
        git: { title: { en: 'Git & VCS', zh: 'Git 与版本控制' } },
        automation: { title: { en: 'Automation', zh: '自动化' } },
        search: { title: { en: 'Web Search', zh: '联网搜索' } },
        database: { title: { en: 'Databases', zh: '数据库' } }
      }
    },
    plugins: communityPlugins
  };

  return res.json(marketIndex);
}

axiomRouter.get('/plugins/index.json', servePluginMarketIndex);
axiomRouter.get('/api/plugins/market', servePluginMarketIndex);
axiomRouter.get('/index.json', servePluginMarketIndex);

// POST /api/plugins/submit - Allows signed-in users to submit new community plugins
axiomRouter.post('/api/plugins/submit', async (req: Request, res: Response) => {
  if (!(await resolveSessionAsync(req))) {
    return res.status(401).json({ error: 'Sign in to submit a plugin.' });
  }
  const { name, title, description, category = 'tools', author, version = '1.0.0', sourceUrl } = req.body || {};
  if (!name || typeof name !== 'string' || !name.startsWith('@') || !name.includes('/')) {
    return res.status(400).json({ error: 'Plugin name must be a valid scoped npm package name (e.g. @community/my-tool).' });
  }

  const existing = communityPlugins.find(p => p.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    return res.status(409).json({ error: 'Plugin with this package name already exists in the marketplace.' });
  }

  const newPlugin: CommunityPlugin = {
    name: name.trim().toLowerCase(),
    title: { en: title?.en || title || name },
    description: { en: description?.en || description || 'Community contributed plugin for Axiom.' },
    author: author || 'Community Contributor',
    homepage: sourceUrl || undefined,
    metadata: { category: ['tools', 'ai', 'workflow', 'database'].includes(category) ? category : 'tools' },
    versions: [
      {
        version: String(version).trim(),
        publishTimestamp: Math.floor(Date.now() / 1000),
        source: { type: 'npm' }
      }
    ]
  };

  communityPlugins.push(newPlugin);
  void syncPluginToSupabase(newPlugin);
  console.log(`[PluginMarket] Successfully registered new community plugin: ${newPlugin.name} v${version}`);

  return res.json({
    success: true,
    message: `Plugin '${newPlugin.name}' registered successfully! It is now live in the Axiom marketplace.`,
    plugin: newPlugin
  });
});

// ── SUPABASE CLOUD DATABASE SYNC ──────────────────────────────────────────

async function syncPluginToSupabase(plugin: CommunityPlugin) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return;
  try {
    await fetch(`${supabaseUrl}/rest/v1/community_plugins`, {
      method: 'POST',
      headers: {
        'apikey': serviceKey,
        'Authorization': `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
      },
      body: JSON.stringify({
        id: plugin.name,
        name: plugin.name,
        version: plugin.versions[0]?.version || '1.0.0',
        category: plugin.metadata.category || 'tools',
        description_en: plugin.description.en || '',
        description_zh: plugin.description.zh || '',
        author: plugin.author || 'Community',
        source_package: plugin.name
      })
    });
  } catch (err) {
    console.warn('[Supabase-Plugin-Sync] Warning:', err);
  }
}

async function initSupabaseSync() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return;
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/axiom_users?select=*`, {
      headers: {
        'apikey': serviceKey,
        'Authorization': `Bearer ${serviceKey}`
      }
    });
    if (res.ok) {
      const users = await res.json() as Array<any>;
      for (const u of users) {
        if (u.api_key && u.email) {
          axiomUsers.set(u.api_key, {
            token: u.api_key,
            userId: u.id || `usr_${u.email.replace(/[^a-z0-9]/gi, '_')}`,
            email: u.email,
            tier: u.tier === 'pro' || u.tier === 'ultra' ? 'pro' : 'free',
            dailyLimit: u.daily_limit || (u.tier === 'pro' || u.tier === 'ultra' ? 20000 : 500),
            requestsToday: u.requests_today || 0,
            lastReset: u.last_reset_date || getTodayString(),
            createdAt: u.created_at || new Date().toISOString()
          });
        }
      }
      console.log(`[Supabase] Successfully loaded ${users.length} users into Axiom auth cache.`);
    }

    // 2. Sync Velo Code users from velo_users table
    const resVelo = await fetch(`${supabaseUrl}/rest/v1/velo_users?select=*`, {
      headers: {
        'apikey': serviceKey,
        'Authorization': `Bearer ${serviceKey}`
      }
    });
    if (resVelo.ok) {
      const vUsers = await resVelo.json() as Array<any>;
      for (const u of vUsers) {
        // No made-up token for a row without one: a user id is not a secret.
        if (u.api_key && u.email) {
          const key = u.api_key;
          veloUsers.set(key, {
            token: key,
            userId: u.id,
            email: u.email,
            name: u.full_name || u.email.split('@')[0],
            avatarUrl: u.avatar_url,
            tier: (u.plan as any) || 'free',
            dailyLimit: u.plan === 'pro' || u.plan === 'ultra' ? 20000 : 100,
            requestsToday: u.requests_today || 0,
            lastReset: getTodayString(),
            createdAt: u.created_at || new Date().toISOString()
          });
        }
      }
      console.log(`[Supabase] Successfully loaded ${vUsers.length} users into Velo auth cache.`);
    }
  } catch (e) {
    console.warn('[Supabase] Initial sync skipped:', e);
  }
}
void initSupabaseSync();

// ── SIGN-IN FROM THE APPS ────────────────────────────────────────────────────

const APP_SCHEMES = new Set(['apidoct', 'axiom']);

// GET /auth/login and GET /auth/start: sign in with Clerk, then open the app.
function handleAuthLogin(req: Request, res: Response) {
  const scheme = String(req.query.scheme || (req.query.platform === 'android' ? 'apidoct' : 'axiom'));
  if (!APP_SCHEMES.has(scheme)) return res.status(400).send('Unknown app.');
  return res.redirect(signInUrl(startAuthorization({ scheme })));
}

axiomRouter.get('/auth/login', handleAuthLogin);
axiomRouter.get('/auth/start', handleAuthLogin);
axiomRouter.get('/login', handleAuthLogin);
axiomRouter.get('/start', handleAuthLogin);

// GET /auth/callback & /callback
function handleAuthCallback(req: Request, res: Response) {
  const token = String(req.query.token || '');
  const scheme = String(req.query.scheme || 'apidoct');
  const email = String(req.query.email || '');

  if (!token) {
    return res.status(400).send('Missing token in callback');
  }
  if (!APP_SCHEMES.has(scheme)) {
    return res.status(400).send('Unknown app.');
  }

  const deepLink = `${scheme}://auth?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`;
  return res.redirect(deepLink);
}

axiomRouter.get('/auth/callback', handleAuthCallback);
axiomRouter.get('/callback', handleAuthCallback);

// POST & GET /auth/verify & /verify
async function handleVerify(req: Request, res: Response) {
  const session = await resolveSessionAsync(req);
  if (!session) {
    return res.status(401).json({ valid: false, error: 'Invalid or expired authentication token' });
  }

  return res.json({
    valid: true,
    user: {
      userId: session.userId,
      email: session.email,
      tier: session.tier,
      dailyLimit: session.dailyLimit,
      requestsToday: session.requestsToday,
      remaining: Math.max(0, session.dailyLimit - session.requestsToday)
    }
  });
}

axiomRouter.all('/auth/verify', handleVerify);
axiomRouter.all('/verify', handleVerify);

/**
 * GET /api/axiom/status
 */
axiomRouter.get('/status', async (req: Request, res: Response) => {
  const session = await resolveSessionAsync(req);
  if (!session) {
    return res.status(401).json({
      authenticated: false,
      message: 'Sign in to your ApiDoct account to access models and track quotas.',
      authUrl: '/auth/login'
    });
  }

  const isPro = session.tier === 'pro';
  const healthyModels = [
    'auto',
    'DeepSeek-V4-Flash',
    'openai/gpt-oss-120b',
    'MiniMaxAI/MiniMax-M2.7',
    'qwen/qwen3.8-max:free',
    'gemini-2.5-flash',
    'codestral-latest',
    'command-r-plus-08-2024',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'fusion'
  ];

  return res.json({
    authenticated: true,
    user: {
      userId: session.userId,
      email: session.email,
      tier: session.tier,
      tierLabel: isPro ? 'Axiom Pro Tier' : 'Axiom Free Tier',
      quota: {
        dailyLimit: session.dailyLimit,
        requestsToday: session.requestsToday,
        remaining: Math.max(0, session.dailyLimit - session.requestsToday),
        resetDate: session.lastReset
      },
      models: healthyModels,
      features: {
        multiModelRouting: true,
        smartFusion: true,
        unlimitedReasoning: true,
        priorityLatency: true,
        encryptedVault: true,
        communityPlugins: true
      }
    }
  });
});

/**
 * POST /api/axiom/auth/connect
 */
axiomRouter.post('/auth/connect', (_req: Request, res: Response) => {
  return res.status(410).json({
    error: 'Signing in with only an email is no longer possible.',
    authUrl: '/auth/login',
  });
});

/**
 * POST /api/axiom/track
 */
axiomRouter.post('/track', async (req: Request, res: Response) => {
  const session = await resolveSessionAsync(req);
  if (!session) {
    return res.status(401).json({ error: 'Unauthorized Axiom session' });
  }

  session.requestsToday += 1;
  return res.json({
    tracked: true,
    requestsToday: session.requestsToday,
    remaining: Math.max(0, session.dailyLimit - session.requestsToday)
  });
});

/**
 * GET /api/axiom/admin/users
 */
axiomRouter.get('/admin/users', (req: Request, res: Response) => {
  if (!isAxiomAdmin(req)) {
    return res.status(403).json({ error: 'Forbidden: Invalid master admin credentials' });
  }

  const list = Array.from(axiomUsers.values()).map(u => ({
    userId: u.userId,
    email: u.email,
    tier: u.tier,
    dailyLimit: u.dailyLimit,
    requestsToday: u.requestsToday,
    createdAt: u.createdAt
  }));

  return res.json({ count: list.length, users: list });
});

// ── DEEPSEEK / AXIOM ACCOUNT PLATFORM & WALLET QUOTA ENDPOINTS ────────────────

async function handleCurrentAccountUser(req: Request, res: Response) {
  const session = await resolveSessionAsync(req);
  if (!session) {
    return res.status(401).json({ code: 40003, msg: 'Unauthorized Axiom session' });
  }

  return res.json({
    code: 0,
    msg: 'success',
    data: {
      biz_code: 0,
      biz_data: {
        id: session.userId,
        email: session.email,
        mobile: '',
        mobile_number: '',
        id_profile: {
          name: session.email.split('@')[0] + (session.tier === 'pro' ? ' (Axiom Pro)' : ' (Axiom Free)'),
          picture: null
        }
      }
    }
  });
}

axiomRouter.all('/auth-api/v0/users/current', handleCurrentAccountUser);
axiomRouter.all('/api/v0/users/current', handleCurrentAccountUser);

async function handleUserSummary(req: Request, res: Response) {
  const session = await resolveSessionAsync(req);
  if (!session) {
    return res.status(401).json({ code: 40003, msg: 'Unauthorized Axiom session' });
  }
  const tier = session.tier;
  const dailyLimit = session.dailyLimit;
  const requestsToday = session.requestsToday;
  const remaining = Math.max(0, dailyLimit - requestsToday);
  const resetDate = session.lastReset;

  return res.json({
    code: 0,
    msg: 'success',
    data: {
      biz_code: 0,
      biz_data: {
        normal_wallets: [
          { currency: 'USD', balance: tier === 'pro' ? '100.00' : '0.00' }
        ],
        bonus_wallets: [],
        subscription: {
          tier,
          plan_label: tier === 'pro' ? 'Axiom Pro' : 'Axiom Free',
          daily_limit: dailyLimit,
          requests_today: requestsToday,
          remaining,
          reset_date: resetDate,
          status: 'active',
        }
      }
    }
  });
}

axiomRouter.all('/api/v0/users/get_user_summary', handleUserSummary);
axiomRouter.all('/auth-api/v0/users/get_user_summary', handleUserSummary);

async function handleUnnotifiedBonuses(req: Request, res: Response) {
  const session = await resolveSessionAsync(req);
  if (!session) {
    return res.status(401).json({ code: 40003, msg: 'Unauthorized Axiom session' });
  }
  return res.json({
    code: 0,
    msg: 'success',
    data: {
      biz_code: 0,
      biz_data: []
    }
  });
}

async function handleBonusNotified(req: Request, res: Response) {
  const session = await resolveSessionAsync(req);
  if (!session) {
    return res.status(401).json({ code: 40003, msg: 'Unauthorized Axiom session' });
  }
  return res.json({ code: 0, msg: 'success', data: { biz_code: 0, biz_data: true } });
}

axiomRouter.all('/api/v0/users/get_unnotified_bonuses', handleUnnotifiedBonuses);
axiomRouter.all('/api/v0/users/ack_bonus_notified', handleBonusNotified);
axiomRouter.all('/api/v0/bonus/get_unnotified_bonuses', handleUnnotifiedBonuses);
axiomRouter.all('/api/v0/bonus/user_bonus_notified', handleBonusNotified);

axiomRouter.post('/auth-api/v0/users/logout', async (req: Request, res: Response) => {
  const token = extractSessionToken(req);
  if (!token) {
    return res.status(401).json({ code: 40003, msg: 'Unauthorized Axiom session' });
  }
  axiomUsers.delete(token);
  veloUsers.delete(token);
  if (hasSupabase) {
    for (const table of ['axiom_users', 'velo_users']) {
      void fetch(`${SUPABASE_URL}/rest/v1/${table}?api_key=eq.${encodeURIComponent(token)}`, {
        method: 'PATCH',
        headers: {
          apikey: SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ api_key: 'revoked_' + crypto.randomBytes(12).toString('hex') }),
      }).catch(() => {});
    }
  }
  return res.json({ code: 0, msg: 'success', data: { biz_code: 0, biz_data: true } });
});

axiomRouter.post('/v1/telemetry/logs', (_req: Request, res: Response) => {
  return res.json({ accepted: true });
});


// ── CLERK & SUPABASE PRODUCTION AUTHENTICATION & ANTI-ABUSE ENGINE ─────────────

const CLERK_SIGN_IN_URL = 'https://usable-redfish-6.accounts.dev/sign-in';

interface DshAuthPendingSession {
  authorizeId: string;
  createdAt: number;
  status: 'pending' | 'success' | 'cancelled';
  token?: string;
  user?: {
    id: string;
    email: string;
    name: string;
    avatarUrl?: string;
    tier: 'free' | 'pro';
  };
  /** The app to open afterwards; without it the app asks for the result itself. */
  scheme?: string;
}

const dshPendingAuths = new Map<string, DshAuthPendingSession>();
const PENDING_AUTH_MS = 10 * 60 * 1000;
const PUBLIC_URL = 'https://apidoct-backend-engine.onrender.com';

function signInUrl(authorizeId: string): string {
  const back = `${PUBLIC_URL}/auth/clerk-callback?authorize_id=${encodeURIComponent(authorizeId)}`;
  return `${CLERK_SIGN_IN_URL}?redirect_url=${encodeURIComponent(back)}`;
}

function startAuthorization(options: { scheme?: string } = {}): string {
  for (const [id, { createdAt }] of dshPendingAuths) {
    if (Date.now() - createdAt > PENDING_AUTH_MS) dshPendingAuths.delete(id);
  }
  const authorizeId = 'dsh_auth_' + crypto.randomBytes(16).toString('hex');
  dshPendingAuths.set(authorizeId, { authorizeId, createdAt: Date.now(), status: 'pending', ...options });
  return authorizeId;
}

function findPendingAuth(authorizeId: unknown): DshAuthPendingSession | undefined {
  const pending = typeof authorizeId === 'string' ? dshPendingAuths.get(authorizeId) : undefined;
  return pending && Date.now() - pending.createdAt <= PENDING_AUTH_MS ? pending : undefined;
}

const deviceIpHistory = new Map<string, Array<{ ip: string; timestamp: number }>>();

function verifyIpAntiAbuse(deviceId?: string, ip?: string): boolean {
  if (!deviceId || !ip) return true;
  const now = Date.now();
  let history = deviceIpHistory.get(deviceId) || [];
  history = history.filter(h => now - h.timestamp < 60000);
  
  const otherIps = history.filter(h => h.ip !== ip);
  if (otherIps.length > 0) {
    return false;
  }
  history.push({ ip, timestamp: now });
  deviceIpHistory.set(deviceId, history);
  return true;
}

async function syncWithSupabase(
  user: { id: string; email: string; name: string; avatarUrl?: string; tier: 'free' | 'pro' | 'ultra' },
  app: 'axiom' | 'velo' = 'axiom',
  issuedToken?: string
) {
  if (!hasSupabase) return;
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/profiles`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
      },
      body: JSON.stringify({
        id: user.id,
        email: user.email,
        full_name: user.name,
        avatar_url: user.avatarUrl || 'https://avatars.githubusercontent.com/u/1',
        provider: 'clerk_google',
        plan: user.tier
      })
    });

    if (app === 'velo') {
      await fetch(`${SUPABASE_URL}/rest/v1/velo_users`, {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_SERVICE_KEY,
          'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify({
          id: user.id,
          email: user.email,
          full_name: user.name,
          avatar_url: user.avatarUrl || 'https://avatars.githubusercontent.com/u/1',
          plan: user.tier,
          api_key: issuedToken || ('velo_key_' + crypto.randomBytes(16).toString('hex')),
          requests_today: 0,
          updated_at: new Date().toISOString()
        })
      });
    } else {
      await fetch(`${SUPABASE_URL}/rest/v1/axiom_users`, {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_SERVICE_KEY,
          'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify({
          id: user.id,
          email: user.email,
          api_key: issuedToken || ('ax_' + crypto.randomBytes(16).toString('hex')),
          tier: user.tier,
          daily_limit: user.tier === 'pro' ? 20000 : 500
        })
      });
    }
  } catch (err) {
    console.error('[Supabase Sync Error]', err);
  }
}

// 1. DSH Auth Init
axiomRouter.post(['/auth-api/v0/dsh/auth_init', '/auth-api/v0/axiom/auth_init'], (req: Request, res: Response) => {
  const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || '127.0.0.1';
  const deviceId = (req.body?.device_id || req.headers['x-device-id'] || 'device_' + clientIp) as string;

  if (!verifyIpAntiAbuse(deviceId, clientIp)) {
    return res.status(403).json({
      code: 40010,
      msg: 'Security Alert: Simultaneous login from multiple IP addresses detected on this device. Request blocked.'
    });
  }

  const authorizeId = startAuthorization();

  return res.json({
    code: 0,
    msg: 'success',
    data: {
      biz_code: 0,
      biz_data: {
        authorize_url: signInUrl(authorizeId),
        authorize_id: authorizeId,
        expires_in: 600
      }
    }
  });
});

// 2. DSH Auth Exchange (Polling)
axiomRouter.post(['/auth-api/v0/dsh/auth_exchange', '/auth-api/v0/axiom/auth_exchange'], (req: Request, res: Response) => {
  const { authorize_id } = req.body || {};
  if (!authorize_id) {
    return res.json({ code: 40001, msg: 'Missing authorize_id' });
  }

  const pending = findPendingAuth(authorize_id);
  if (!pending) {
    return res.json({ code: 40004, msg: 'Authorization session expired or not found' });
  }

  if (pending.status === 'cancelled') {
    dshPendingAuths.delete(authorize_id);
    return res.json({ code: 40003, msg: 'Authorization was cancelled' });
  }

  if (pending.status === 'pending') {
    return res.json({
      code: 0,
      msg: 'success',
      data: {
        biz_code: 10001,
        biz_data: null
      }
    });
  }

  if (pending.status === 'success' && pending.user && pending.token) {
    dshPendingAuths.delete(authorize_id);
    return res.json({
      code: 0,
      msg: 'success',
      data: {
        biz_code: 0,
        biz_data: {
          token: pending.token,
          authorized_url: '',
          user: {
            id: pending.user.id,
            email: pending.user.email,
            id_profile: {
              name: pending.user.name,
              picture: pending.user.avatarUrl || 'https://avatars.githubusercontent.com/u/1'
            }
          }
        }
      }
    });
  }

  return res.json({ code: 50000, msg: 'Unknown auth status' });
});

// 3. DSH Auth Cancel
axiomRouter.post(['/auth-api/v0/dsh/auth_cancel', '/auth-api/v0/axiom/auth_cancel'], (req: Request, res: Response) => {
  const { authorize_id } = req.body || {};
  if (authorize_id && dshPendingAuths.has(authorize_id)) {
    dshPendingAuths.set(authorize_id, {
      ...dshPendingAuths.get(authorize_id)!,
      status: 'cancelled'
    });
  }
  return res.json({ code: 0, msg: 'success', data: { biz_code: 0, biz_data: true } });
});

const CLERK_PUBLISHABLE_KEY = process.env.CLERK_PUBLISHABLE_KEY || 'pk_test_dXNhYmxlLXJlZGZpc2gtNi5jbGVyay5hY2NvdW50cy5kZXYk';
const CLERK_JWKS_URL = 'https://usable-redfish-6.accounts.dev/.well-known/jwks.json';
let cachedJwks: { keys: Array<{ kid?: string; kty: string; n?: string; e?: string }> ; fetchedAt: number } | null = null;

async function getClerkJwks() {
  if (cachedJwks && Date.now() - cachedJwks.fetchedAt < 3600_000) return cachedJwks.keys;
  const r = await fetch(CLERK_JWKS_URL);
  if (!r.ok) throw new Error('Failed to fetch Clerk JWKS');
  const data = (await r.json()) as { keys?: Array<{ kid?: string; kty: string; n?: string; e?: string }> };
  cachedJwks = { keys: data.keys || [], fetchedAt: Date.now() };
  return cachedJwks.keys;
}

async function verifyClerkJwtSignature(jwt: string): Promise<{ sub: string; sid?: string } | null> {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as { kid?: string; alg?: string };
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as { sub?: string; sid?: string; exp?: number; nbf?: number };
  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.sub || (payload.exp !== undefined && payload.exp < nowSec) || (payload.nbf !== undefined && payload.nbf > nowSec + 30)) {
    return null;
  }
  const keys = await getClerkJwks();
  const jwk = (header.kid ? keys.find(k => k.kid === header.kid) : keys[0]) || keys[0];
  if (!jwk) return null;
  const pubKey = crypto.createPublicKey({ key: jwk as any, format: 'jwk' });
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const sig = Buffer.from(sigB64, 'base64url');
  if (!verifier.verify(pubKey, sig)) return null;
  return { sub: payload.sub, sid: payload.sid };
}

async function fetchClerkUser(userId: string): Promise<{ id: string; email: string; name: string; avatarUrl?: string } | null> {
  const r = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
    headers: { Authorization: `Bearer ${CLERK_SECRET_KEY}` },
  });
  if (!r.ok) return null;
  const u = (await r.json()) as any;
  const primaryEmail = (u.email_addresses || []).find((e: any) => e.id === u.primary_email_address_id)?.email_address
    || u.email_addresses?.[0]?.email_address;
  if (!primaryEmail) return null;
  const fullName = [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.username || primaryEmail.split('@')[0];
  return {
    id: u.id,
    email: primaryEmail,
    name: fullName,
    avatarUrl: u.image_url || undefined,
  };
}

async function verifyClerkSession(opts: { clerkToken?: string; sessionId?: string }): Promise<{ id: string; email: string; name: string; avatarUrl?: string } | null> {
  if (!CLERK_SECRET_KEY) return null;
  try {
    if (opts.clerkToken) {
      const claims = await verifyClerkJwtSignature(opts.clerkToken);
      if (!claims) return null;
      return await fetchClerkUser(claims.sub);
    }
    if (opts.sessionId) {
      const sr = await fetch(`https://api.clerk.com/v1/sessions/${encodeURIComponent(opts.sessionId)}`, {
        headers: { Authorization: `Bearer ${CLERK_SECRET_KEY}` },
      });
      if (!sr.ok) return null;
      const sess = (await sr.json()) as { status?: string; user_id?: string };
      if (sess.status !== 'active' || !sess.user_id) return null;
      return await fetchClerkUser(sess.user_id);
    }
  } catch {
    return null;
  }
  return null;
}

async function resolveUserTierFromSupabase(userId: string, email: string, table: 'axiom_users' | 'velo_users'): Promise<'free' | 'pro'> {
  const allowPro = (process.env.AXIOM_PRO_EMAILS || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  if (allowPro.includes(email.toLowerCase())) return 'pro';
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?id=eq.${encodeURIComponent(userId)}&limit=1`, {
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
    });
    if (r.ok) {
      const rows = (await r.json()) as any[];
      const row = Array.isArray(rows) ? rows[0] : null;
      const stored = row?.tier ?? row?.plan;
      if (stored === 'pro' || stored === 'ultra') return 'pro';
    }
  } catch {
    // Fallback to free tier
  }
  return 'free';
}

// The domain of Clerk's API is the readable part of the publishable key.
function clerkApiOrigin(): string {
  const encoded = CLERK_PUBLISHABLE_KEY.replace(/^pk_(test|live)_/, '');
  return `https://${Buffer.from(encoded, 'base64').toString('utf8').replace(/\$$/, '')}`;
}

function callbackPagePolicy(nonce: string): string {
  const clerk = clerkApiOrigin();
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' https://cdn.jsdelivr.net ${clerk} https://challenges.cloudflare.com`,
    `connect-src 'self' ${clerk}`,
    "img-src 'self' data: https://img.clerk.com",
    "style-src 'self' 'unsafe-inline'",
    'frame-src https://challenges.cloudflare.com',
    "worker-src 'self' blob:",
    "form-action 'self'",
    "base-uri 'self'",
  ].join('; ');
}

// 4. Clerk OAuth Callback Redirect Handler (Client verifies Clerk browser session, then posts JWT to /auth/clerk-complete)
axiomRouter.get('/auth/clerk-callback', (req: Request, res: Response) => {
  const asked = String(req.query.authorize_id ?? '');
  const authorizeId = /^dsh_auth_[0-9a-f]{32}$/.test(asked) ? asked : '';
  const nonce = crypto.randomBytes(16).toString('base64');
  res.setHeader('Content-Security-Policy', callbackPagePolicy(nonce));
  return res.send(`<!DOCTYPE html>
<html>
  <head>
    <title>Axiom Authorization</title>
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
      .card { background: #1e293b; padding: 2.5rem; border-radius: 1rem; box-shadow: 0 10px 25px rgba(0,0,0,0.5); text-align: center; max-width: 420px; border: 1px solid #334155; }
      h2 { margin: 0 0 0.5rem; color: #38bdf8; }
      p { color: #94a3b8; font-size: 0.95rem; }
    </style>
    <script async nonce="${nonce}" crossorigin="anonymous" data-clerk-publishable-key="${CLERK_PUBLISHABLE_KEY}" src="https://cdn.jsdelivr.net/npm/@clerk/clerk-js@latest/dist/clerk.browser.js"></script>
  </head>
  <body>
    <div class="card">
      <h2 id="title">Verifying your Clerk session...</h2>
      <p id="msg">Please wait while Axiom confirms your signed-in account.</p>
    </div>
    <script nonce="${nonce}">
      (async function () {
        const authorizeId = ${JSON.stringify(authorizeId)};
        const fallbackLogin = ${JSON.stringify(signInUrl(authorizeId))};
        const waitForClerk = async () => {
          for (let i = 0; i < 60; i++) {
            if (window.Clerk) return window.Clerk;
            await new Promise(r => setTimeout(r, 100));
          }
          return null;
        };
        const clerk = await waitForClerk();
        if (!clerk) {
          document.getElementById('title').textContent = 'Verification Failed';
          document.getElementById('msg').textContent = 'Could not load Clerk SDK.';
          return;
        }
        await clerk.load();
        if (!clerk.session) {
          window.location.href = fallbackLogin;
          return;
        }
        const clerkToken = await clerk.session.getToken();
        const r = await fetch('/auth/clerk-complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ authorize_id: authorizeId, clerkToken, sessionId: clerk.session.id })
        });
        const data = await r.json();
        if (!r.ok || !data.success) {
          document.getElementById('title').textContent = 'Authorization Failed';
          document.getElementById('msg').textContent = data.error || 'Could not verify Clerk session.';
          return;
        }
        document.getElementById('title').textContent = 'Authentication Successful';
        document.getElementById('msg').textContent = 'Signed in as ' + data.user.email + ' (' + data.user.tier.toUpperCase() + '). You can close this tab and return to Axiom.';
        if (data.deepLink) {
          const open = document.createElement('a');
          open.href = data.deepLink;
          open.textContent = 'Open the app';
          open.style.color = '#38bdf8';
          document.querySelector('.card').append(open);
          window.location.href = data.deepLink;
          return;
        }
        setTimeout(() => window.close(), 2500);
      })();
    </script>
  </body>
</html>`);
});

axiomRouter.post('/auth/clerk-complete', async (req: Request, res: Response) => {
  const { authorize_id, clerkToken, sessionId } = req.body || {};
  const verified = await verifyClerkSession({ clerkToken, sessionId });
  if (!verified) {
    return res.status(401).json({ success: false, error: 'Invalid or unverified Clerk session' });
  }
  const tier = await resolveUserTierFromSupabase(verified.id, verified.email, 'axiom_users');
  const token = 'axiom_live_' + crypto.randomBytes(24).toString('hex');
  const user = { ...verified, tier };

  axiomUsers.set(token, {
    token,
    userId: user.id,
    email: user.email,
    tier: user.tier,
    dailyLimit: tier === 'pro' ? 20000 : 500,
    requestsToday: 0,
    lastReset: getTodayString(),
    createdAt: new Date().toISOString(),
  });
  void syncWithSupabase(user, 'axiom', token);

  const pending = findPendingAuth(authorize_id);
  if (pending) {
    pending.status = 'success';
    pending.token = token;
    pending.user = user;
  }
  const deepLink = pending?.scheme
    ? `${pending.scheme}://auth?token=${encodeURIComponent(token)}&email=${encodeURIComponent(user.email)}&tier=${user.tier}`
    : undefined;
  if (deepLink) dshPendingAuths.delete(authorize_id);
  return res.json({ success: true, deepLink, user: { id: user.id, email: user.email, name: user.name, tier: user.tier } });
});

// 5. Universal Clerk-Supabase Auth Sync Endpoint (Used by Velo Code & Web App)
axiomRouter.post('/api/auth/clerk-sync', async (req: Request, res: Response) => {
  const { clerkToken, sessionId, app = 'axiom' } = req.body || {};
  const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || '127.0.0.1';
  const deviceId = req.body?.deviceId || ('dev_' + clientIp);

  if (!verifyIpAntiAbuse(deviceId, clientIp)) {
    return res.status(403).json({
      error: 'Security Alert: Simultaneous login from multiple IPs detected on this device. Blocked.'
    });
  }

  const verified = await verifyClerkSession({ clerkToken, sessionId });
  if (!verified) {
    return res.status(401).json({
      error: 'Unauthorized: Valid Clerk verification (clerkToken or sessionId) is required.'
    });
  }

  const isVelo = app === 'velo';
  const tier = await resolveUserTierFromSupabase(verified.id, verified.email, isVelo ? 'velo_users' : 'axiom_users');
  const user = { ...verified, tier };
  const token = (isVelo ? 'velo_session_' : 'axiom_session_') + crypto.randomBytes(24).toString('hex');

  if (isVelo) {
    veloUsers.set(token, {
      token,
      userId: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      tier: user.tier,
      dailyLimit: tier === 'pro' ? 20000 : 100,
      requestsToday: 0,
      lastReset: getTodayString(),
      createdAt: new Date().toISOString()
    });
    void syncWithSupabase(user, 'velo', token);
  } else {
    axiomUsers.set(token, {
      token,
      userId: user.id,
      email: user.email,
      tier: user.tier,
      dailyLimit: tier === 'pro' ? 20000 : 500,
      requestsToday: 0,
      lastReset: getTodayString(),
      createdAt: new Date().toISOString()
    });
    void syncWithSupabase(user, 'axiom', token);
  }

  return res.json({
    success: true,
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      tier: user.tier,
      dailyLimit: tier === 'pro' ? 20000 : (isVelo ? 100 : 500)
    }
  });
});

// 6. Axiom Cloud Model Listing (GET /models for llm-deepseek-account & Axiom clients)
axiomRouter.get('/models', async (req: Request, res: Response) => {
  const session = await resolveSessionAsync(req);
  if (!session) {
    return res.status(401).json({ error: { message: 'Valid Axiom session required for Axiom Cloud models', type: 'authentication_error' } });
  }
  const caps = { anthropic_messages: { system_prompt_update: 'in-history', tool_update: 'addition-only' } };
  return res.json({
    object: 'list',
    data: [
      {
        id: 'axiom-flash',
        name: 'Axiom Flash',
        context_window: 1048576,
        max_output_tokens: 16384,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        api_capabilities: caps,
        client_metadata: { axiom: { badge: { text: 'Fast', tone: 'info' } } }
      },
      {
        id: 'axiom-pro',
        name: 'Axiom Pro',
        context_window: 1048576,
        max_output_tokens: 16384,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        api_capabilities: caps,
        client_metadata: { axiom: { badge: { text: 'Reasoning', tone: 'success' } } }
      },
      {
        id: 'auto',
        name: 'Axiom Auto (Smart Router)',
        context_window: 1048576,
        max_output_tokens: 16384,
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
        api_capabilities: caps,
        client_metadata: { axiom: { badge: { text: 'Auto', tone: 'neutral' } } }
      }
    ]
  });
});

// 7. Axiom Cloud Session & Settings Sync (GET/POST /api/axiom/sessions/sync or /sessions/sync)
const syncedSessions = new Map<string, Array<{ sessionId: string; title?: string; updatedAt: string; payload: unknown }>>();

async function syncSessionToSupabase(userId: string, sessionId: string, title: string | undefined, payload: unknown) {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/axiom_sessions`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates',
      },
      body: JSON.stringify({
        id: `${userId}:${sessionId}`,
        user_id: userId,
        session_id: sessionId,
        title: title || 'Untitled Session',
        payload,
        updated_at: new Date().toISOString(),
      }),
    });
  } catch {
    // Graceful best-effort cloud persistence alongside in-memory store
  }
}

axiomRouter.get('/sessions/sync', async (req: Request, res: Response) => {
  const session = await resolveSessionAsync(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized Axiom session' });
  const items = syncedSessions.get(session.userId) || [];
  return res.json({ success: true, userId: session.userId, sessions: items });
});

axiomRouter.post('/sessions/sync', async (req: Request, res: Response) => {
  const session = await resolveSessionAsync(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized Axiom session' });
  const { sessionId, title, payload } = req.body || {};
  if (!sessionId || typeof sessionId !== 'string') {
    return res.status(400).json({ error: 'sessionId is required' });
  }
  const updatedAt = new Date().toISOString();
  const list = syncedSessions.get(session.userId) || [];
  const next = list.filter(item => item.sessionId !== sessionId);
  next.unshift({ sessionId, title, updatedAt, payload: payload ?? {} });
  syncedSessions.set(session.userId, next.slice(0, 100));
  void syncSessionToSupabase(session.userId, sessionId, typeof title === 'string' ? title : undefined, payload ?? {});
  return res.json({ success: true, sessionId, updatedAt, totalSynced: next.length });
});
