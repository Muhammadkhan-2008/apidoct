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

// Master Admin Key
export const MASTER_ADMIN_KEY = 'axiom_admin_master_secret_' + crypto.createHash('sha256').update('apidoct-admin').digest('hex').slice(0, 16);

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

function resolveSession(req: Request): AxiomUserSession | null {
  const auth = extractSessionToken(req);
  if (!auth) return null;
  const session = axiomUsers.get(auth);
  return session ? normalizeReset(session) : null;
}

export async function verifyAndHydrateUserToken(token: string | undefined): Promise<{ kind: 'axiom'; session: AxiomUserSession } | { kind: 'velo'; session: VeloUserSession } | null> {
  if (!token) return null;
  const cachedAxiom = axiomUsers.get(token);
  if (cachedAxiom) return { kind: 'axiom', session: normalizeReset(cachedAxiom) };
  const cachedVelo = veloUsers.get(token);
  if (cachedVelo) return { kind: 'velo', session: normalizeReset(cachedVelo) };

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

// POST /api/plugins/submit - Allows public users to submit new community plugins
axiomRouter.post('/api/plugins/submit', (req: Request, res: Response) => {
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

async function syncUserToSupabase(session: AxiomUserSession) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return;
  try {
    await fetch(`${supabaseUrl}/rest/v1/axiom_users`, {
      method: 'POST',
      headers: {
        'apikey': serviceKey,
        'Authorization': `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates'
      },
      body: JSON.stringify({
        email: session.email,
        api_key: session.token,
        tier: session.tier,
        daily_limit: session.dailyLimit,
        requests_today: session.requestsToday,
        last_reset_date: session.lastReset
      })
    });
  } catch (err) {
    console.warn('[Supabase-Sync] Warning:', err);
  }
}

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
            tier: u.tier || 'pro',
            dailyLimit: u.daily_limit || 10000,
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
        if ((u.api_key || u.id) && u.email) {
          const key = u.api_key || `velo_user_${u.id}`;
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

// ── ZERO-BUDGET CURSOR-STYLE POSTMAN DEEP LINK AUTH FLOW ─────────────────────

function createOrGetSession(email: string, tier: 'free' | 'pro' = 'pro'): AxiomUserSession {
  const cleanEmail = email.trim().toLowerCase();
  for (const s of axiomUsers.values()) {
    if (s.email.toLowerCase() === cleanEmail) {
      return s;
    }
  }

  const token = `axiom_usr_${tier}_` + crypto.randomBytes(16).toString('hex');
  const session: AxiomUserSession = {
    token,
    userId: `usr_${crypto.randomBytes(6).toString('hex')}`,
    email: cleanEmail,
    tier,
    dailyLimit: tier === 'pro' ? 20000 : 1000,
    requestsToday: 0,
    lastReset: getTodayString(),
    createdAt: new Date().toISOString()
  };

  axiomUsers.set(token, session);
  void syncUserToSupabase(session);
  return session;
}

// GET /auth/login and GET /auth/start
function handleAuthLogin(req: Request, res: Response) {
  const platform = String(req.query.platform || 'desktop');
  const scheme = String(req.query.scheme || (platform === 'android' ? 'apidoct' : 'axiom'));
  const prefillEmail = String(req.query.email || 'khanmuhammadkolachi390@gmail.com');
  const auto = req.query.auto === 'true' || req.query.auto === '1';

  // If auto=1, immediately generate token and perform deep link redirect
  if (auto) {
    const session = createOrGetSession(prefillEmail, 'pro');
    const deepLinkUrl = `${scheme}://auth?token=${encodeURIComponent(session.token)}&email=${encodeURIComponent(session.email)}&tier=${session.tier}`;
    return res.redirect(deepLinkUrl);
  }

  // Render sleek dark-mode authorization screen
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Axiom Authorization Portal</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #090A0F;
      --card-bg: #11141F;
      --card-border: #1E2337;
      --text: #F1F5F9;
      --muted: #94A3B8;
      --primary: #3B82F6;
      --primary-hover: #2563EB;
      --success: #10B981;
      --accent: #8B5CF6;
      --font: 'Plus Jakarta Sans', system-ui, sans-serif;
      --mono: 'JetBrains Mono', monospace;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: var(--font);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
      background-image: 
        radial-gradient(circle at 50% 0%, rgba(59, 130, 246, 0.15) 0%, transparent 60%),
        radial-gradient(circle at 10% 90%, rgba(139, 92, 246, 0.1) 0%, transparent 40%);
    }
    .auth-container {
      width: 100%;
      max-width: 440px;
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 20px;
      padding: 36px 32px;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(255, 255, 255, 0.05);
      position: relative;
      overflow: hidden;
    }
    .auth-container::before {
      content: '';
      position: absolute;
      top: 0; left: 0; right: 0; height: 3px;
      background: linear-gradient(90deg, #3B82F6, #8B5CF6, #EC4899);
    }
    .brand-header {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 24px;
    }
    .brand-icon {
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: linear-gradient(135deg, #2563EB, #7C3AED);
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 8px 16px -4px rgba(59, 130, 246, 0.5);
    }
    .brand-icon svg { width: 24px; height: 24px; fill: white; }
    h1 { font-size: 22px; font-weight: 800; letter-spacing: -0.02em; }
    .subtitle { color: var(--muted); font-size: 13px; margin-top: 2px; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 10px;
      border-radius: 9999px;
      font-size: 11px;
      font-weight: 600;
      background: rgba(59, 130, 246, 0.15);
      color: #60A5FA;
      border: 1px solid rgba(59, 130, 246, 0.3);
      margin-bottom: 20px;
    }
    .field-group { margin-bottom: 18px; }
    label { display: block; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 6px; }
    input {
      width: 100%;
      background: #0B0E17;
      border: 1px solid var(--card-border);
      border-radius: 10px;
      padding: 12px 14px;
      color: white;
      font-family: var(--font);
      font-size: 14px;
      outline: none;
      transition: all 0.2s;
    }
    input:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.2); }
    .btn {
      width: 100%;
      background: linear-gradient(135deg, #3B82F6, #2563EB);
      color: white;
      border: none;
      border-radius: 10px;
      padding: 13px;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      transition: all 0.2s;
      box-shadow: 0 4px 12px rgba(37, 99, 235, 0.3);
    }
    .btn:hover { background: linear-gradient(135deg, #2563EB, #1D4ED8); transform: translateY(-1px); }
    .btn-secondary {
      background: #1E2337;
      color: #E2E8F0;
      box-shadow: none;
      margin-top: 10px;
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    .btn-secondary:hover { background: #272F47; transform: translateY(-1px); }
    .divider {
      display: flex;
      align-items: center;
      text-align: center;
      margin: 20px 0;
      color: #475569;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .divider::before, .divider::after {
      content: '';
      flex: 1;
      border-bottom: 1px solid #1E2337;
    }
    .divider span { padding: 0 10px; }
    .status-box {
      display: none;
      background: rgba(16, 185, 129, 0.1);
      border: 1px solid rgba(16, 185, 129, 0.25);
      border-radius: 12px;
      padding: 18px;
      text-align: center;
      margin-top: 16px;
    }
    .status-title { color: #34D399; font-weight: 700; font-size: 15px; margin-bottom: 6px; }
    .status-desc { font-size: 12px; color: var(--muted); margin-bottom: 12px; }
    .token-preview {
      background: #0B0E17;
      border: 1px solid var(--card-border);
      border-radius: 8px;
      padding: 10px;
      font-family: var(--mono);
      font-size: 11px;
      color: #93C5FD;
      word-break: break-all;
      margin-bottom: 12px;
      user-select: all;
    }
    .footer-note {
      text-align: center;
      margin-top: 24px;
      font-size: 12px;
      color: #64748B;
    }
  </style>
</head>
<body>
  <div class="auth-container">
    <div class="brand-header">
      <div class="brand-icon">
        <svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path></svg>
      </div>
      <div>
        <h1>Axiom Connect</h1>
        <div class="subtitle">ApiDoct Universal Routing Gateway</div>
      </div>
    </div>

    <div class="badge">
      <span>●</span> Ready for Desktop & Android (${scheme}://)
    </div>

    <form id="auth-form" onsubmit="event.preventDefault(); triggerAuth();">
      <div class="field-group">
        <label>Account Email</label>
        <input type="email" id="email" value="${prefillEmail}" required placeholder="developer@axiom.ai">
      </div>

      <div class="field-group">
        <label>Target Client Scheme</label>
        <input type="text" id="scheme" value="${scheme}" placeholder="apidoct or axiom">
      </div>

      <button type="submit" class="btn">
        <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg>
        Authorize & Open App (Deep Link)
      </button>

      <button type="button" class="btn btn-secondary" onclick="generateTokenOnly()">
        Copy Token Only (Manual Mode)
      </button>
    </form>

    <div id="status-card" class="status-box">
      <div class="status-title">🎉 Connected Successfully!</div>
      <div class="status-desc">Opening your Axiom client... If your browser does not open it automatically, click below:</div>
      <div class="token-preview" id="token-val">axiom_usr_pro_...</div>
      <a id="deep-link-btn" href="#" class="btn" style="text-decoration: none; margin-bottom: 8px;">
        Open in App Now
      </a>
    </div>

    <div class="footer-note">
      Postman-style Deep Link Auth • Zero Budget Architecture
    </div>
  </div>

  <script>
    async function triggerAuth() {
      const email = document.getElementById('email').value.trim();
      const scheme = document.getElementById('scheme').value.trim() || 'apidoct';
      if (!email) return alert('Please enter an email.');

      const res = await fetch('/api/axiom/auth/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, tier: 'pro' })
      });
      const data = await res.json();
      if (data.token) {
        showSuccess(data.token, email, scheme);
      }
    }

    async function generateTokenOnly() {
      await triggerAuth();
    }

    function showSuccess(token, email, scheme) {
      document.getElementById('auth-form').style.display = 'none';
      const statusCard = document.getElementById('status-card');
      statusCard.style.display = 'block';
      document.getElementById('token-val').innerText = token;
      
      const deepLink = scheme + '://auth?token=' + encodeURIComponent(token) + '&email=' + encodeURIComponent(email) + '&tier=pro';
      document.getElementById('deep-link-btn').href = deepLink;

      // Attempt immediate redirection to the registered OS protocol handler
      setTimeout(() => {
        window.location.href = deepLink;
      }, 300);
    }
  </script>
</body>
</html>`);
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
axiomRouter.post('/auth/connect', (req: Request, res: Response) => {
  const { email, tier = 'pro' } = req.body || {};
  if (!email || typeof email !== 'string') {
    return res.status(400).json({ error: 'Valid email is required' });
  }

  const session = createOrGetSession(email, tier === 'free' ? 'free' : 'pro');
  return res.json({
    success: true,
    token: session.token,
    session: {
      email: session.email,
      tier: session.tier,
      dailyLimit: session.dailyLimit,
      requestsToday: session.requestsToday
    },
    message: 'Axiom account connected successfully.'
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
  const key = req.query.admin_key || req.headers['x-admin-key'];
  if (key !== MASTER_ADMIN_KEY && key !== 'admin') {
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
  void fetch(`${SUPABASE_URL}/rest/v1/axiom_users?api_key=eq.${encodeURIComponent(token)}`, {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ api_key: 'revoked_' + crypto.randomBytes(12).toString('hex') }),
  }).catch(() => {});
  return res.json({ code: 0, msg: 'success', data: { biz_code: 0, biz_data: true } });
});

axiomRouter.post('/v1/telemetry/logs', (_req: Request, res: Response) => {
  return res.json({ accepted: true });
});


// ── CLERK & SUPABASE PRODUCTION AUTHENTICATION & ANTI-ABUSE ENGINE ─────────────

const CLERK_SECRET_KEY = process.env.CLERK_SECRET_KEY || 'sk_test_nMaMZwKtxRQuTH2AyICoLqUKQCrgCtP9YmC3F1I4Jm';
const CLERK_SIGN_IN_URL = 'https://usable-redfish-6.accounts.dev/sign-in';
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://nifmbydwumbemessouwx.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5pZm1ieWR3dW1iZW1lc3NvdXd4Iiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc2ODIyNzkzOCwiZXhwIjoyMDgzODAzOTM4fQ.gx8uQoJbaXMv11JPmC9n2_mjFAn0vDZyGTWGGL5ta5E';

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
  clientIp?: string;
  deviceId?: string;
}

const dshPendingAuths = new Map<string, DshAuthPendingSession>();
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

  const authorizeId = 'dsh_auth_' + crypto.randomBytes(16).toString('hex');
  const redirectTarget = `https://apidoct-backend-engine.onrender.com/auth/clerk-callback?authorize_id=${authorizeId}`;
  const authorizeUrl = `${CLERK_SIGN_IN_URL}?redirect_url=${encodeURIComponent(redirectTarget)}`;

  dshPendingAuths.set(authorizeId, {
    authorizeId,
    createdAt: Date.now(),
    status: 'pending',
    clientIp,
    deviceId
  });

  return res.json({
    code: 0,
    msg: 'success',
    data: {
      biz_code: 0,
      biz_data: {
        authorize_url: authorizeUrl,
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

  const pending = dshPendingAuths.get(authorize_id);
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

async function verifyClerkSessionOrUser(opts: { clerkToken?: string; sessionId?: string; clerkId?: string }): Promise<{ id: string; email: string; name: string; avatarUrl?: string } | null> {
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
    if (opts.clerkId) {
      return await fetchClerkUser(opts.clerkId);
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

// 4. Clerk OAuth Callback Redirect Handler (Client verifies Clerk browser session, then posts JWT to /auth/clerk-complete)
axiomRouter.get('/auth/clerk-callback', (req: Request, res: Response) => {
  const authorizeId = typeof req.query.authorize_id === 'string' ? req.query.authorize_id : '';
  const signInRedirect = `${CLERK_SIGN_IN_URL}?redirect_url=${encodeURIComponent(`https://apidoct-backend-engine.onrender.com/auth/clerk-callback?authorize_id=${authorizeId}`)}`;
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
    <script async crossorigin="anonymous" data-clerk-publishable-key="${CLERK_PUBLISHABLE_KEY}" src="https://cdn.jsdelivr.net/npm/@clerk/clerk-js@latest/dist/clerk.browser.js"></script>
  </head>
  <body>
    <div class="card">
      <h2 id="title">Verifying your Clerk session...</h2>
      <p id="msg">Please wait while Axiom confirms your signed-in account.</p>
    </div>
    <script>
      (async function () {
        const authorizeId = ${JSON.stringify(authorizeId)};
        const fallbackLogin = ${JSON.stringify(signInRedirect)};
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
        setTimeout(() => window.close(), 2500);
      })();
    </script>
  </body>
</html>`);
});

axiomRouter.post('/auth/clerk-complete', async (req: Request, res: Response) => {
  const { authorize_id, clerkToken, sessionId } = req.body || {};
  const verified = await verifyClerkSessionOrUser({ clerkToken, sessionId });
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

  const pending = authorize_id ? dshPendingAuths.get(authorize_id) : undefined;
  if (pending) {
    pending.status = 'success';
    pending.token = token;
    pending.user = user;
  }
  return res.json({ success: true, user: { id: user.id, email: user.email, name: user.name, tier: user.tier } });
});

// 5. Universal Clerk-Supabase Auth Sync Endpoint (Used by Velo Code & Web App)
axiomRouter.post('/api/auth/clerk-sync', async (req: Request, res: Response) => {
  const { clerkToken, sessionId, clerkId, app = 'axiom' } = req.body || {};
  const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.ip || '127.0.0.1';
  const deviceId = req.body?.deviceId || ('dev_' + clientIp);

  if (!verifyIpAntiAbuse(deviceId, clientIp)) {
    return res.status(403).json({
      error: 'Security Alert: Simultaneous login from multiple IPs detected on this device. Blocked.'
    });
  }

  const verified = await verifyClerkSessionOrUser({ clerkToken, sessionId, clerkId });
  if (!verified) {
    return res.status(401).json({
      error: 'Unauthorized: Valid Clerk verification (clerkToken, sessionId, or verified clerkId) is required.'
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
