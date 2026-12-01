import express, { Request, Response } from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import { musicHandler } from './server/music/index';
import { extProxyHandler } from './server/ext/proxy';

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '10mb' }));

  // API Health Check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  // 音乐在线试听：iTunes Search 代理（浏览器直连失败时的兜底）
  app.get('/api/music/search', async (req: Request, res: Response) => {
    try {
      const term = String(req.query.term || req.query.q || '').slice(0, 100);
      if (!term) return res.status(400).json({ error: 'term required' });
      const limit = String(Math.min(50, Number(req.query.limit) || 25));
      const url = String(req.query.provider) === 'deezer'
        ? `https://api.deezer.com/search?${new URLSearchParams({ q: term, limit }).toString()}`
        : `https://itunes.apple.com/search?${new URLSearchParams({ term, media: 'music', entity: 'song', limit, country: String(req.query.country || 'cn').slice(0, 2) }).toString()}`;
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      res.status(r.status).json(await r.json());
    } catch (e: any) {
      res.status(502).json({ error: e?.message || 'upstream failed' });
    }
  });

  // 网易云 / QQ 音乐：扫码登录、歌单、搜索、取音源（登录凭证由浏览器随请求带上，服务端不保存）
  app.all('/api/mp/:action', musicHandler);

  // 扩展 API（向量记忆 / MiniMax 语音 / 生图）通用转发，绕开浏览器 CORS
  app.post('/api/ext-proxy', express.json({ limit: '25mb' }), extProxyHandler);

  // Build clean upstream headers
  function buildUpstreamHeaders(apiKey?: string, baseUrl: string = ''): Record<string, string> {
    const cleanKey = (apiKey || '').trim().replace(/^Bearer\s+/i, '');
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'OpenAI/NodeJS/4.50.0 (compatible; MonoAI/1.0)',
      'Accept': 'text/event-stream, application/json, */*',
    };

    if (cleanKey) {
      headers['Authorization'] = `Bearer ${cleanKey}`;
      if (baseUrl.includes('.openai.azure.com') || baseUrl.includes('.azurewebsites.net')) {
        headers['api-key'] = cleanKey;
      }
    }

    if (baseUrl.includes('openrouter.ai')) {
      headers['HTTP-Referer'] = 'https://mono.ai';
      headers['X-Title'] = 'Mono AI';
    }

    return headers;
  }

  /**
   * 严格确定性计算唯一的 OpenAI-compatible Chat Completions 请求 Endpoint
   * 绝不使用多路径模糊猜测，杜绝 /v1/v1 或 /chat/completions/chat/completions 等重复拼接
   */
  function getChatCompletionsUrl(rawUrl?: string): string {
    let url = (rawUrl || 'https://api.openai.com/v1').trim();
    if (!url) {
      url = 'https://api.openai.com/v1';
    }
    if (!/^https?:\/\//i.test(url)) {
      url = `https://${url}`;
    }

    // 分离 query 参数（如 ?api-version=...），避免干扰路径匹配
    const [baseUrlWithoutQuery, ...queryParts] = url.split('?');
    const queryPart = queryParts.length > 0 ? `?${queryParts.join('?')}` : '';

    // 去除末尾所有多余的斜杠
    const clean = baseUrlWithoutQuery.replace(/\/+$/, '');

    // 1. 如果用户已填写了完整 /chat/completions，直接使用，绝不重复拼接
    if (clean.toLowerCase().endsWith('/chat/completions')) {
      return `${clean}${queryPart}`;
    }

    // 2. 如果 Base URL 以版本号结尾（例如 /v1, /v2, /v3, /v4, /v1beta, /api/v1, /compatible-mode/v1 等）
    // 仅拼接 /chat/completions，绝不再次添加 /v1
    if (/\/(v\d+(?:beta\d*)?)$/i.test(clean)) {
      return `${clean}/chat/completions${queryPart}`;
    }

    // 3. 检查 URL path
    try {
      const parsed = new URL(clean);
      // 如果没有路径或路径仅为根目录（例如 https://api.openai.com 或 https://api.deepseek.com）
      if (!parsed.pathname || parsed.pathname === '/') {
        return `${clean}/v1/chat/completions${queryPart}`;
      }
    } catch {}

    // 4. 其他包含自定义子路径的 URL（例如 https://my-proxy.com/openai），直接拼接 /chat/completions
    return `${clean}/chat/completions${queryPart}`;
  }

  // Helper for /models endpoint resolution
  function getCandidateModelsUrls(rawUrl?: string): string[] {
    let url = (rawUrl || 'https://api.openai.com/v1').trim();
    if (!url) url = 'https://api.openai.com/v1';
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    url = url.replace(/\/+$/, '');

    const [baseUrlNoQuery, queryString] = url.split('?');
    const queryPart = queryString ? `?${queryString}` : '';
    const candidates: string[] = [];

    if (baseUrlNoQuery.endsWith('/models')) {
      candidates.push(`${baseUrlNoQuery}${queryPart}`);
    }
    if (baseUrlNoQuery.endsWith('/v1')) {
      candidates.push(`${baseUrlNoQuery}/models${queryPart}`);
      candidates.push(`${baseUrlNoQuery.slice(0, -3)}/models${queryPart}`);
    } else {
      candidates.push(`${baseUrlNoQuery}/v1/models${queryPart}`);
      candidates.push(`${baseUrlNoQuery}/models${queryPart}`);
      candidates.push(`${baseUrlNoQuery}/api/v1/models${queryPart}`);
    }
    return Array.from(new Set(candidates.filter(Boolean)));
  }

  // Fetch Available Models handler (supported under both /api/fetch-models and /api/models)
  const handleFetchModels = async (req: Request, res: Response) => {
    try {
      const { baseUrl, apiKey } = req.body || {};
      const candidateUrls = getCandidateModelsUrls(baseUrl);
      const headers = buildUpstreamHeaders(apiKey, baseUrl);

      let response: any = null;
      for (const targetUrl of candidateUrls) {
        try {
          const r = await fetch(targetUrl, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(10000),
          });
          if (r.ok) {
            response = r;
            break;
          }
          if (r.status !== 404 && r.status !== 403 && !response) {
            response = r;
          }
        } catch {
          // continue to next candidate URL
        }
      }

      if (response && response.ok) {
        const data = await response.json();
        let rawList: any[] = [];
        if (Array.isArray(data)) {
          rawList = data;
        } else if (Array.isArray(data?.data)) {
          rawList = data.data;
        } else if (Array.isArray(data?.models)) {
          rawList = data.models;
        } else if (data?.data && typeof data.data === 'object') {
          rawList = Object.values(data.data);
        }

        const modelsList = rawList
          .map((m: any) => (typeof m === 'string' ? m : m.id || m.name || m.model))
          .filter(Boolean);

        if (modelsList.length > 0) {
          return res.json({ success: true, models: modelsList });
        }
      }

      // Fallback: If remote model listing returned empty or error, provide full preset list
      const presetModels = [
        'deepseek-chat',
        'deepseek-reasoner',
        'gpt-4o',
        'gpt-4o-mini',
        'claude-3-5-sonnet-20241022',
        'claude-3-haiku-20240307',
        'gemini-2.5-flash',
        'gemini-2.5-pro',
        'qwen-max',
        'qwen-plus',
        'moonshot-v1-8k',
        'glm-4-flash',
      ];
      return res.json({ success: true, models: presetModels, note: '已为您载入常用通用预置模型列表' });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: `拉取模型失败: ${err?.message || '网络连接失败，请检查 Base URL 和 API Key'}`,
      });
    }
  };

  app.post('/api/fetch-models', handleFetchModels);
  app.post('/api/models', handleFetchModels);

  // Test API Connection Endpoint
  app.post('/api/test-connection', async (req: Request, res: Response) => {
    try {
      const { baseUrl, apiKey, modelName } = req.body || {};
      const startTime = Date.now();

      if (apiKey && apiKey.trim().length > 0) {
        const targetUrl = getChatCompletionsUrl(baseUrl);
        const model = modelName || 'gpt-4o-mini';
        const headers = buildUpstreamHeaders(apiKey, baseUrl);

        const testPayload: any = {
          model,
          messages: [{ role: 'user', content: 'Ping' }],
          max_tokens: 32,
        };

        let response: any;
        try {
          response = await fetch(targetUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(testPayload),
            signal: AbortSignal.timeout(15000),
          });
        } catch (fetchErr: any) {
          return res.status(500).json({
            success: false,
            error: `网络连接失败: ${fetchErr?.message || '无法访问目标接口'}`,
          });
        }

        const latency = Date.now() - startTime;

        if (response.ok) {
          const data = await response.json();
          return res.json({
            success: true,
            latency,
            message: `成功连接至 ${model}！响应时延: ${latency}ms`,
            responseSample: data?.choices?.[0]?.message?.content || 'OK',
          });
        } else {
          const errText = await response.text();
          let parsedError = errText;
          try {
            const errObj = JSON.parse(errText);
            parsedError = errObj?.error?.message || errObj?.message || errText;
          } catch {}

          let hint = '';
          if (response.status === 403) {
            hint = '【403 诊断提示：请检查 API Key 权限或模型配额】';
          } else if (response.status === 401) {
            hint = '【401 诊断提示：API Key 无效或未授权】';
          } else if (response.status === 404) {
            hint = `【404 诊断提示：接口路径未找到，请求 URL: ${targetUrl}】`;
          }

          return res.status(response.status || 500).json({
            success: false,
            latency,
            error: `API 返回错误 (${response.status}): ${parsedError.slice(0, 300)} ${hint}`,
          });
        }
      } else {
        // Test default Gemini API
        const geminiKey = process.env.GEMINI_API_KEY;
        if (!geminiKey) {
          return res.status(400).json({
            success: false,
            error: '请在设置中输入您的 API Key，或配置 GEMINI_API_KEY 环境变量。',
          });
        }

        const ai = new GoogleGenAI({ apiKey: geminiKey });
        const result = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: 'Ping',
        });

        const latency = Date.now() - startTime;
        return res.json({
          success: true,
          latency,
          message: `内置 Gemini AI 可用！响应时延: ${latency}ms`,
          responseSample: result.text || 'OK',
        });
      }
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: `连接测试失败: ${err?.message || '未知网络错误'}`,
      });
    }
  });

  // OpenAI Format Proxy & Stream Completion Endpoint
  app.post('/api/chat/completions', async (req: Request, res: Response) => {
    try {
      const {
        baseUrl,
        apiKey,
        modelName,
        messages = [],
        temperature = 0.7,
        maxTokens,
        systemPrompt = '',
        stream = true,
      } = req.body || {};

      // If user supplied custom OpenAI API key
      if (apiKey && apiKey.trim().length > 0) {
        const targetUrl = getChatCompletionsUrl(baseUrl);
        const model = modelName || 'gpt-4o-mini';
        const headers = buildUpstreamHeaders(apiKey, baseUrl);

        // Prepend system prompt if provided and not already in messages
        let formattedMessages = [...messages];
        if (systemPrompt && !formattedMessages.some((m) => m.role === 'system')) {
          formattedMessages.unshift({ role: 'system', content: systemPrompt });
        }

        const openaiPayload: any = {
          model,
          messages: formattedMessages.map((m: any) => ({
            role: m.role,
            content: m.content,
          })),
          stream: Boolean(stream),
        };

        if (typeof temperature === 'number') {
          openaiPayload.temperature = temperature;
        }

        if (maxTokens && Number(maxTokens) > 0) {
          openaiPayload.max_tokens = Number(maxTokens);
        }

        // 超时只管“连上并拿到响应头”（60s）和“流中途长时间没有新数据”（120s）；
        // 之前是整个请求 60s 一刀切，长回复 / 思考型模型会被中途掐断，表现为回复被截断
        const upstreamCtl = new AbortController();
        let upstreamTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => upstreamCtl.abort(), 60000);
        const bumpIdle = () => {
          if (upstreamTimer) clearTimeout(upstreamTimer);
          upstreamTimer = setTimeout(() => upstreamCtl.abort(), 120000);
        };
        res.on('close', () => {
          if (upstreamTimer) clearTimeout(upstreamTimer);
          if (!res.writableEnded) upstreamCtl.abort(); // 前端断开 / 点了暂停：别白白继续烧上游
        });
        let upstreamRes: any;
        try {
          upstreamRes = await fetch(targetUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(openaiPayload),
            signal: upstreamCtl.signal,
          });
          bumpIdle();
        } catch (fetchErr: any) {
          if (upstreamTimer) clearTimeout(upstreamTimer);
          return res.status(500).json({
            error: {
              message: `网络连接失败: ${fetchErr?.message || '无法连接至目标 API 接口'}`,
            },
          });
        }

        if (!upstreamRes.ok) {
          const errBody = await upstreamRes.text();
          let parsedError = errBody;
          try {
            const errObj = JSON.parse(errBody);
            parsedError = errObj?.error?.message || errObj?.message || errBody;
          } catch {}

          let displayError = `API 响应异常 (${upstreamRes.status}): ${parsedError}`;
          if (upstreamRes.status === 403) {
            displayError += ' 【提示：API 返回 403 Forbidden。请检查 API Key 是否有效或是否有该模型权限】';
          } else if (upstreamRes.status === 401) {
            displayError += ' 【提示：API Key 未授权或无效，请检查密钥】';
          } else if (upstreamRes.status === 404) {
            displayError += ` 【提示：接口路径 404 未找到，实际请求 URL: ${targetUrl}】`;
          }

          return res.status(upstreamRes.status || 500).json({
            error: {
              message: displayError,
            },
          });
        }

        // Check if upstream returned SSE stream or plain JSON
        const contentType = upstreamRes.headers.get('content-type') || '';
        
        if (stream) {
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Connection', 'keep-alive');

          if (contentType.includes('text/event-stream') && upstreamRes.body) {
            const reader = (upstreamRes.body as any).getReader();
            const decoder = new TextDecoder();

            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                bumpIdle();
                res.write(decoder.decode(value, { stream: true }));
              }
            } catch (streamErr) {
              console.warn('[chat] 上游流中途中断：', (streamErr as any)?.message);
            } finally {
              if (upstreamTimer) clearTimeout(upstreamTimer);
            }
            res.end();
            return;
          } else {
            // Non-SSE response from upstream (e.g. proxy returned whole JSON or HTML error page)
            const rawBody = await upstreamRes.text();

            // Detect if upstream returned an HTML page (e.g., 502/504 Bad Gateway, Cloudflare, 404 HTML)
            if (rawBody.includes('<!DOCTYPE html') || rawBody.includes('<html') || rawBody.includes('<body')) {
              const titleMatch = rawBody.match(/<title>(.*?)<\/title>/i);
              const pageTitle = titleMatch ? titleMatch[1].trim() : '上游接口返回网页/错误页面';
              const cleanMsg = `API 返回错误 (${upstreamRes.status}): ${pageTitle}。请检查 Base URL 是否正确或 API Key 额度。`;
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: cleanMsg } }] })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }

            try {
              const parsed = JSON.parse(rawBody);
              const textContent =
                parsed?.choices?.[0]?.message?.content ||
                parsed?.choices?.[0]?.delta?.content ||
                parsed?.choices?.[0]?.text ||
                parsed?.response ||
                rawBody;
              const sseData = {
                choices: [{ delta: { content: textContent } }],
              };
              res.write(`data: ${JSON.stringify(sseData)}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            } catch {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: rawBody } }] })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }
          }
        } else {
          const data = await upstreamRes.json();
          return res.json(data);
        }
      }

      // Fallback: Internal Gemini API
      const geminiKey = process.env.GEMINI_API_KEY;
      if (!geminiKey) {
        return res.status(401).json({
          error: {
            message: '未配置 API Key。请在 [设置 App -> API 板块] 中填写您的 OpenAI API Key，并点击保存。',
          },
        });
      }

      const ai = new GoogleGenAI({ apiKey: geminiKey });
      
      // Construct prompt history for Gemini
      let fullPromptHistory = '';
      if (systemPrompt) {
        fullPromptHistory += `系统指令: ${systemPrompt}\n\n`;
      }
      messages.forEach((msg: any) => {
        const roleLabel = msg.role === 'user' ? '用户' : msg.role === 'assistant' ? 'AI' : '系统';
        fullPromptHistory += `${roleLabel}: ${msg.content}\n`;
      });

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const responseStream = await ai.models.generateContentStream({
          model: 'gemini-2.5-flash',
          contents: fullPromptHistory,
        });

        for await (const chunk of responseStream) {
          const chunkText = chunk.text || '';
          const sseData = {
            choices: [
              {
                delta: { content: chunkText },
              },
            ],
          };
          res.write(`data: ${JSON.stringify(sseData)}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      } else {
        const result = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: fullPromptHistory,
        });

        return res.json({
          choices: [
            {
              message: {
                role: 'assistant',
                content: result.text || '',
              },
            },
          ],
        });
      }
    } catch (err: any) {
      console.error('Chat Completion error:', err);
      return res.status(500).json({
        error: {
          message: err?.message || '请求服务发生异常，请检查网络或 API 设置。',
        },
      });
    }
  });

  // Vite middleware in dev mode
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();

