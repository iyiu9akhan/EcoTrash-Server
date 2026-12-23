import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { requireAuth, type AuthDependencies } from '../middleware/auth.js';
import { createRateLimit, type RateLimitOptions } from '../middleware/rate-limit.js';
import {
  ASSISTANT_SYSTEM_INSTRUCTION,
  createGeminiClient,
  GeminiProviderError,
  requireGeminiConfig,
  type AssistantTurn,
  type GeminiIntegration,
} from '../services/gemini.js';

export const ASSISTANT_MAX_MESSAGE_CHARS = 2_000;
export const ASSISTANT_MAX_HISTORY_TURNS = 16;
export const ASSISTANT_MAX_TOTAL_CHARS = 12_000;

/** Default budget: 10 chat turns per minute per authenticated user. */
export const DEFAULT_ASSISTANT_RATE_LIMIT = {
  windowMs: 60_000,
  max: 10,
} as const;

const historyEntrySchema = z
  .object({
    role: z.enum(['user', 'assistant']),
    content: z.string().trim().min(1).max(ASSISTANT_MAX_MESSAGE_CHARS),
  })
  .strict();

export const assistantChatRequestSchema = z
  .object({
    message: z.string().trim().min(1).max(ASSISTANT_MAX_MESSAGE_CHARS),
    history: z.array(historyEntrySchema).max(ASSISTANT_MAX_HISTORY_TURNS).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const totalChars =
      value.message.length +
      (value.history ?? []).reduce((sum, entry) => sum + entry.content.length, 0);

    if (totalChars > ASSISTANT_MAX_TOTAL_CHARS) {
      ctx.addIssue({
        code: 'custom',
        path: ['history'],
        message: `Conversation is too long (max ${ASSISTANT_MAX_TOTAL_CHARS} characters)`,
      });
    }
  });

export type AssistantChatInput = z.infer<typeof assistantChatRequestSchema>;

/**
 * Normalizes client history into one alternating conversation ending with the
 * new user message. Consecutive turns from the same role are merged, a leading
 * assistant turn is dropped, and the result is capped. The client can never
 * inject a system instruction: only user/assistant roles pass validation.
 */
export function buildConversation(
  message: string,
  history: readonly AssistantTurn[] = [],
): AssistantTurn[] {
  const merged: AssistantTurn[] = [];

  for (const turn of [...history, { role: 'user' as const, content: message }]) {
    const previous = merged[merged.length - 1];
    if (previous && previous.role === turn.role) {
      previous.content = `${previous.content}\n\n${turn.content}`;
    } else {
      merged.push({ role: turn.role, content: turn.content });
    }
  }

  while (merged.length > 0 && merged[0]?.role !== 'user') {
    merged.shift();
  }

  return merged.slice(-(ASSISTANT_MAX_HISTORY_TURNS + 1));
}

function toAssistantError(error: unknown): AppError {
  if (error instanceof GeminiProviderError) {
    switch (error.kind) {
      case 'timeout':
        return new AppError('The recycling assistant took too long to respond. Please try again.', {
          statusCode: 504,
          code: 'ASSISTANT_TIMEOUT',
          details: { retryAfterSeconds: 5 },
        });
      case 'rate-limit':
        return new AppError(
          'The recycling assistant is receiving too many requests. Please try again shortly.',
          {
            statusCode: 429,
            code: 'ASSISTANT_RATE_LIMITED',
            details: { retryAfterSeconds: 30 },
          },
        );
      case 'quota':
        return new AppError(
          'The recycling assistant usage limit is exhausted right now. Please try again later.',
          {
            statusCode: 503,
            code: 'ASSISTANT_QUOTA_EXCEEDED',
            details: { retryAfterSeconds: 60 },
          },
        );
      case 'model':
        return new AppError('The recycling assistant model is unavailable right now.', {
          statusCode: 503,
          code: 'ASSISTANT_MODEL_UNAVAILABLE',
        });
      case 'configuration':
        return new AppError('The recycling assistant is not available right now.', {
          statusCode: 503,
          code: 'ASSISTANT_NOT_CONFIGURED',
        });
      default:
        return new AppError(
          'The recycling assistant is temporarily unavailable. Please try again.',
          { statusCode: 502, code: 'ASSISTANT_PROVIDER_ERROR' },
        );
    }
  }

  // Unknown client/provider failures are collapsed into a safe response: raw
  // errors, stack traces and secrets never reach the browser.
  return new AppError('The recycling assistant is temporarily unavailable. Please try again.', {
    statusCode: 502,
    code: 'ASSISTANT_PROVIDER_ERROR',
  });
}

export interface AssistantRouterOptions {
  authDependencies: AuthDependencies;
  geminiIntegration?: GeminiIntegration;
  rateLimit?: Partial<Omit<RateLimitOptions, 'now' | 'key'>> & {
    now?: () => number;
  };
}

export function createAssistantRouter({
  authDependencies,
  geminiIntegration,
  rateLimit,
}: AssistantRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);

  const limiter = createRateLimit({
    windowMs: rateLimit?.windowMs ?? DEFAULT_ASSISTANT_RATE_LIMIT.windowMs,
    max: rateLimit?.max ?? DEFAULT_ASSISTANT_RATE_LIMIT.max,
    scope: 'assistant',
    code: 'ASSISTANT_RATE_LIMITED',
    message: 'Too many assistant messages. Please wait a moment and try again.',
    ...(rateLimit?.now ? { now: rateLimit.now } : {}),
  });

  router.post('/chat', authenticate, limiter, async (req, res) => {
    const input = assistantChatRequestSchema.parse(req.body);
    const config = requireGeminiConfig(geminiIntegration?.config ?? {});
    const client = geminiIntegration?.client ?? createGeminiClient(config);
    const messages = buildConversation(input.message, input.history ?? []);

    try {
      const reply = await client.generateReply({
        systemInstruction: ASSISTANT_SYSTEM_INSTRUCTION,
        messages,
      });
      res.status(200).json({ reply });
    } catch (error) {
      const assistantError = toAssistantError(error);
      if (assistantError.code === 'ASSISTANT_RATE_LIMITED') {
        res.setHeader('Retry-After', '30');
      } else if (assistantError.code === 'ASSISTANT_TIMEOUT') {
        res.setHeader('Retry-After', '5');
      } else if (assistantError.code === 'ASSISTANT_QUOTA_EXCEEDED') {
        res.setHeader('Retry-After', '60');
      }
      throw assistantError;
    }
  });

  return router;
}
