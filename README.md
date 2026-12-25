<div align="center">

# 🚀 ApiDoct - High-Performance Unified AI Gateway & Telemetry Dashboard

**One OpenAI & Anthropic-compatible local endpoint to aggregate 40+ AI providers with 1B+ monthly token auto-routing.**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-18+-brightgreen.svg)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-Ready-cyan.svg)](#-docker-deployment)
[![Android Termux](https://img.shields.io/badge/Termux-Supported-green.svg)](#-android-termux-installation)

[Official Website](https://apidoct.netlify.app) · [GitHub Repository](https://github.com/Muhammadkhan-2008/apidoct) · [API Documentation](#-api-endpoints-reference)

</div>

---

## 📖 Table of Contents
- [🌟 What is ApiDoct?](#-what-is-apidoct)
- [🏗️ System Architecture](#️-system-architecture)
- [🤖 Supported Providers & Models](#-supported-providers--models)
- [✨ Key Features](#-key-features)
- [🚀 Quick Start Guide](#-quick-start-guide)
- [🐳 Docker Deployment](#-docker-deployment)
- [📱 Android Termux Setup & Troubleshooting](#-android-termux-setup--troubleshooting)
- [🛠️ API Endpoints Reference](#️-api-endpoints-reference)
- [💻 Coding Agents Integration](#-coding-agents-integration)
- [⚙️ Environment Variables Reference](#️-environment-variables-reference)
- [🔒 Security & AES-256 Vault](#-security--aes-256-vault)
- [📄 License & Credits](#-license--credits)

---

## 🌟 What is ApiDoct?

**ApiDoct** is an open-source, self-hosted AI Gateway, Proxy Router, and Telemetry Dashboard created by **Muhammad Khan** ([@Muhammadkhan-2008](https://github.com/Muhammadkhan-2008)). It pools free and premium API keys across **40+ AI providers** (Google Gemini, Groq, DeepSeek, Kimi Moonshot, Zhipu GLM, SiliconFlow, Cerebras, OpenCode, Together, Fireworks, Perplexity, Cloudflare, etc.) into a single, unified `/v1` endpoint.

Instead of hitting rate limits or managing multiple API schemas, ApiDoct acts as a local proxy router on `http://localhost:3001`:
- **Intelligent Auto-routing:** Automatically maps incoming prompts to the highest-ranking active provider.
- **Millisecond Failovers:** Swaps candidate keys transparently when an HTTP 429 (Rate Limit) occurs.
- **Web Search Engine Integration:** Built-in real-time internet search citations via `/api/search`.
- **Termux Android Ready:** Fully compatible with ARM Linux, Termux, Windows, Linux, and macOS.

---

## 🏗️ System Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│                   CLIENT APPLICATIONS & AGENTS                   │
│   (Claude Code, Cursor, Aider, Continue, Python, Node.js SDKs)   │
└─────────────────────────────────┬────────────────────────────────┘
                                  │ HTTP / SSE Stream
                                  ▼
┌──────────────────────────────────────────────────────────────────┐
│                      APIDOCT GATEWAY ENGINE                      │
│                          (Port 3001)                             │
│                                                                  │
│  ┌───────────────────────┐   ┌────────────────────────────────┐  │
│  │ Ingestion & Auth Gate │   │   AES-256 Encrypted SQLite Vault │  │
│  └───────────┬───────────┘   └───────────────┬────────────────┘  │
│              │                               │                   │
│              ▼                               ▼                   │
│  ┌────────────────────────────────────────────────────────────┐  │
│  │           SMART ROUTER & FALLBACK SCORING LADDER           │  │
│  │   (Model Alias Resolution -> Key Scoring -> Auto-Fallback) │  │
│  └───────────────────────────┬────────────────────────────────┘  │
└──────────────────────────────┼───────────────────────────────────┘
                               │ HTTPS Outbound Proxy
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│                    UPSTREAM AI PROVIDERS (40+)                   │
│ (DeepSeek, Google Gemini, Groq, Kimi, Zhipu, SiliconFlow, etc.)  │
└──────────────────────────────────────────────────────────────────┘
```

---

## 🤖 Supported Providers & Models

ApiDoct natively supports **40+ AI providers** and over **300+ models**:

| Provider Name | Popular Models | Free Tier Limits | Rate Limits |
| :--- | :--- | :--- | :--- |
| **DeepSeek** | DeepSeek V3 (MoE), DeepSeek R1 | Free Promo / 12M Budget | 180 tps |
| **Google AI** | Gemini 2.5 Flash, Gemini 3.0 Pro | 1.5B+ Tokens / Month | 15 RPM • 1,500 RPD |
| **Groq** | Llama 3.3 70B, Llama 3.1 8B, Whisper | 14.4k RPD per key | 350 - 800 tps |
| **Moonshot Kimi** | Kimi K1, Kimi K3 Pro (200K Ctx) | 15M Budget | 190 tps |
| **Zhipu AI (Z.ai)** | GLM 4 Flash, GLM 5.2 Ultra | 50M Budget | 310 tps |
| **SiliconFlow** | Qwen 2.5 7B, DeepSeek R1 | 100M Free Budget | 420 tps |
| **Cerebras** | Qwen3 235B, Llama 3.3 70B | 20k RPD per key | 850 - 2,500 tps |
| **Together AI** | Llama 3.3 70B Turbo, Qwen 2.5 Coder | 20M Budget | 280 tps |
| **OpenCode Zen** | DeepSeek V4 Flash, Nemotron 70B | Free Tier Promo | 210 tps |
| **Mistral AI** | Mistral Large 3, Codestral | 14M Budget | 140 tps |

---

## ✨ Key Features

- ⚡ **Unified OpenAI / Anthropic Compatible API:** Point any coding agent (Claude Code, Cursor, Aider, Cline, Continue) or SDK to `http://localhost:3001/v1`.
- 🌐 **Live Web Search & Citations:** Enable real-time internet search for prompts directly within the gateway.
- 📊 **Telemetry & 1B+ Tokens Pool Dashboard:** Beautiful glassmorphic UI displaying consumed vs. remaining token quota, latency stats, and timestamped per-model logs.
- 🔑 **Unified Key System:** Generate and manage master API keys with rate-limiting and access permissions.
- 🔒 **Encrypted Key Vault:** Upstream keys are encrypted at rest using AES-256-GCM.
- 📱 **Cross-Platform Compatibility:** Runs on Windows, macOS, Linux, and Android (Termux).

---

## 🚀 Quick Start Guide

### Prerequisites
- **Node.js** v18.0 or higher
- **npm** v9.0 or higher

### Installation & Execution

```bash
# 1. Clone the repository
git clone https://github.com/Muhammadkhan-2008/apidoct.git
cd apidoct

# 2. Install workspace dependencies
npm install

# 3. Launch Gateway & Dashboard
npm run dev
```

Access the interfaces:
- **Dashboard UI:** `http://localhost:3001`
- **OpenAI Proxy Endpoint:** `http://localhost:3001/v1/chat/completions`

---

## 🐳 Docker Deployment

### Docker 1-Liner
```bash
docker run -d \
  --name apidoct \
  -p 3001:3001 \
  -e PORT=3001 \
  -e ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  --restart unless-stopped \
  ghcr.io/apidoct/apidoct:latest
```

---

## ☁️ Render (or any host without a disk)

A free Render service loses its database whenever it sleeps, and so everything you change in the dashboard. Either keep an encrypted copy elsewhere (`FREEAPI_DB_BACKUP_*`): it is saved a few seconds after every change and loaded at the start. Or keep the provider keys in Render's own secret settings: they are applied at every start. Neither touches this repository.

1. **Environment → Environment Variables**

   | Name | Value |
   | :--- | :--- |
   | `ENCRYPTION_KEY` | `openssl rand -hex 32` |
   | `UNIFIED_API_KEY` | the key your apps send, at least 32 characters |
   | `ADMIN_EMAIL`, `ADMIN_PASSWORD` | your dashboard login; the password needs at least 12 characters |
   | `FREEAPI_CONFIG_PATH` | `/etc/secrets/apidoct-config.json` |
   | `KEYS_WRITE_ONLY` | `true`: keys can be added, tested and removed, but no address hands one out, the gateway's own key included |
   | `MANAGEMENT_TOKEN` | lets another server of yours use the dashboard's API, at least 32 characters |
   | `FREEAPI_DB_BACKUP_URL`, `FREEAPI_DB_BACKUP_TOKEN`, `FREEAPI_DB_BACKUP_KEY` | keeps an encrypted copy of the database at an address that takes `PUT` and `GET`, and loads it at the start |

2. **Environment → Secret Files**: add `apidoct-config.json` with your provider keys, see [the format](docs/install.md#declarative-startup-config).

A key that was ever committed to a public repository is public for good. Make a new one at the provider and delete the old one there.

---

## 📱 Android Termux Setup & Troubleshooting

ApiDoct runs natively on Android mobile devices via **Termux** using Node.js 22.13+ built-in `node:sqlite` database driver:

```bash
# 1. Update Termux repositories & install Node.js 22+
pkg update && pkg upgrade -y
pkg install nodejs-lts git python build-essential -y

# 2. Clone ApiDoct repository
git clone https://github.com/Muhammadkhan-2008/apidoct.git
cd apidoct

# 3. Install dependencies & start server
npm install
npm run dev -w server
```

> **💡 Termux ARM Troubleshooting Note:**  
> If `better-sqlite3` fails to compile native C++ binaries on Termux ARM64, ApiDoct automatically catches the platform error and seamlessly falls back to the native `node:sqlite` driver built into Node.js 22.13+. No manual compilation flags needed!

---

## 🛠️ API Endpoints Reference

### 1. OpenAI Chat Completions (`POST /v1/chat/completions`)
```bash
curl http://localhost:3001/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_APIDOCT_KEY" \
  -d '{
    "model": "auto",
    "messages": [
      { "role": "user", "content": "Explain quantum computing in simple terms." }
    ],
    "temperature": 0.7,
    "stream": true
  }'
```

### 2. Anthropic Messages (`POST /v1/messages`)
```bash
curl http://localhost:3001/v1/messages \
  -H "x-api-key: YOUR_APIDOCT_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-3-5-sonnet",
    "max_tokens": 1024,
    "messages": [
      { "role": "user", "content": "Write a Python script to parse JSON." }
    ]
  }'
```

### 3. Real-Time Web Search Engine (`POST /api/search`)
```bash
curl http://localhost:3001/api/search \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_APIDOCT_KEY" \
  -d '{
    "query": "latest DeepSeek V4 model release news",
    "maxResults": 5
  }'
```

---

## 💻 Coding Agents Integration

### Claude Code CLI
```bash
export ANTHROPIC_BASE_URL="http://localhost:3001/v1"
export ANTHROPIC_API_KEY="YOUR_APIDOCT_KEY"
claude
```

### Continue VS Code Extension (`~/.continue/config.json`)
```json
{
  "models": [
    {
      "title": "ApiDoct Auto Router",
      "provider": "openai",
      "model": "auto",
      "apiBase": "http://localhost:3001/v1",
      "apiKey": "YOUR_APIDOCT_KEY"
    }
  ]
}
```

### 🤖 Custom AI Agents, Local Chatbots & Frameworks Setup

ApiDoct is **NOT limited to famous tools** (like Claude Code, Cursor, or Aider). It is engineered to power **ANY custom AI Agent, Local Chatbot, or Framework** (CrewAI, LangChain, AutoGen, LlamaIndex, custom scripts) that you build!

#### 1. Custom Python Agent / Chatbot (CrewAI, LangChain, AutoGen)
```python
from openai import OpenAI

# Connect your local custom AI agent directly to ApiDoct Unified Gateway
client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="YOUR_APIDOCT_KEY"
)

# Auto-route prompt across 40+ free AI providers
response = client.chat.completions.create(
    model="auto",  # Or specific model like "deepseek/deepseek-chat", "groq/llama-3.3-70b"
    messages=[
        {"role": "system", "content": "You are a custom AI agent running on localhost."},
        {"role": "user", "content": "Execute agent task and return results."}
    ]
)

print(response.choices[0].message.content)
```

#### 2. Custom Node.js / JavaScript Local Agent
```javascript
import OpenAI from 'openai';

const agent = new OpenAI({
  baseURL: 'http://localhost:3001/v1',
  apiKey: 'YOUR_APIDOCT_KEY',
});

async function runAgent() {
  const res = await agent.chat.completions.create({
    model: 'auto',
    messages: [{ role: 'user', content: 'Analyze input data and generate report' }],
  });
  console.log(res.choices[0].message.content);
}

runAgent();
```

---

## ⚙️ Environment Variables Reference

| Variable Name | Default Value | Description |
| :--- | :--- | :--- |
| `PORT` | `3001` | HTTP port for gateway server and dashboard UI. |
| `HOST_BIND` | `0.0.0.0` | Network binding interface (`0.0.0.0` for local network access). |
| `ENCRYPTION_KEY` | Auto-generated | 64-character hex key used to encrypt API keys in SQLite vault. |
| `UNIFIED_API_KEY` | Auto-generated | The key your apps send. Set it when the host loses its database on a restart. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | None | The owner's dashboard account, created at the start while no account exists. |
| `FREEAPI_CONFIG_PATH` | None | JSON file with provider keys and models, applied at every start. |
| `KEYS_WRITE_ONLY` | `false` | `true` turns off every way to read a key back: provider keys (export, reveal, sync token) and the gateway's own key. |
| `MANAGEMENT_TOKEN` | None | Bearer token for the dashboard's API, for a server of yours. At least 32 characters. |
| `APIDOCT_CONTEXT_HANDOFF` | `on_model_switch` | Mode for injecting context recaps on fallback model switches. |
| `STICKY_SESSION_TTL_MINUTES` | `30` | Minutes to pin multi-turn chat threads to the same provider. |

---

## 🔒 Security & AES-256 Vault

ApiDoct encrypts all upstream API keys at rest using **AES-256-GCM** authenticated encryption inside the local SQLite database. Keys are decrypted strictly in RAM for microseconds during request execution and are never exposed in log files or API payloads.

---

## 📜 Acknowledgements & Credits

ApiDoct is an upgraded, independent AI Gateway & Management Suite developed by **Muhammad khan** (`@Muhammadkhan-2008`). It features custom architecture enhancements including 1B+ token quota auto-routing, real-time web search engines, live telemetry, and an interactive Chatbot interface.

Special acknowledgement to **Tashfeen Ahmed** for early open-source inspiration under the MIT License.

---

## 📄 License

Distributed under the **MIT License**. See `LICENSE` for more information.
