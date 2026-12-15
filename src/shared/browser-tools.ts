import { z } from 'zod';

/** Older grants and queued receipts remain readable during upgrade. */
export const browserToolCodeSchema = z.union([z.string().regex(/^[0-9]{8}$/), z.string().uuid()]);

export const browserToolRequestSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  token: browserToolCodeSchema,
  tool: z.enum(['read_file', 'list_directory', 'write_file']),
  path: z.string().min(1).max(2048),
  content: z.string().max(32768).optional(),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional()
}).strict();
export type BrowserToolRequest = z.infer<typeof browserToolRequestSchema>;
/** Local outbox custody, not a model-facing request or filesystem grant. */
export const browserToolReceiptSchema = z.object({
  token: browserToolCodeSchema, conversationId: z.string().min(1).max(200),
  projectId: z.string().uuid(), replyId: z.string().min(1).max(256),
  tool: browserToolRequestSchema.shape.tool, path: browserToolRequestSchema.shape.path,
  writePermission: z.enum(['create', 'edit']).optional(),
  refused: z.boolean().optional(), unmaskedSecrets: z.boolean().optional()
}).strict();
export type BrowserToolReceipt = z.infer<typeof browserToolReceiptSchema>;
