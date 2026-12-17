import { optional } from '../../utils/optional.js';
import { AnthropicProvider } from './anthropic.js';
import { OllamaProvider } from './ollama.js';
import { OpenAiCompatibleProvider } from './openai-compatible.js';
import { LlamaCppProvider } from './llama-cpp.js';
import { emberpathSettings } from './emberpath.js';
import type { LlmProvider, ProviderId } from './types.js';

const emberpath = emberpathSettings();

const providers: Record<ProviderId, LlmProvider> = {
  ollama: new OllamaProvider(),
  llamacpp: new LlamaCppProvider(),
  openai: new OpenAiCompatibleProvider({ id: 'openai', name: 'OpenAI-compatible', baseUrl: process.env['OPENAI_API_URL'] ?? 'https://api.openai.com/v1', ...optional("apiKey", process.env['OPENAI_API_KEY']) }),
  anthropic: new AnthropicProvider(),
  openrouter: new OpenAiCompatibleProvider({ id: 'openrouter', name: 'OpenRouter', baseUrl: process.env['OPENROUTER_API_URL'] ?? 'https://openrouter.ai/api/v1', ...optional("apiKey", process.env['OPENROUTER_API_KEY']), defaultHeaders: {
      'HTTP-Referer': process.env['OPENROUTER_HTTP_REFERER'] ?? 'https://magnus.local',
      'X-Title': process.env['OPENROUTER_APP_NAME'] ?? 'Magnus AI',
    } }),
  // Opt-in: configured only when MAGNUS_EMBERPATH_URL, _API_KEY and _MODEL are all set.
  emberpath: new OpenAiCompatibleProvider({ id: 'emberpath', name: 'Emberpath', baseUrl: emberpath?.baseUrl ?? '', ...optional("apiKey", emberpath?.apiKey) }),
};

export function getLlmProvider(id: ProviderId): LlmProvider {
  return providers[id];
}
